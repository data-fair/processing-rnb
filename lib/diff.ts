import { createReadStream, createWriteStream } from 'node:fs'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { parse } from 'csv-parse'
import type { ProcessingContext } from '@data-fair/lib-common-types/processings.js'
import type { ProcessingConfig } from '#types/processingConfig/index.ts'
import { getDataset, patchExtras, pushRows } from './datasets.ts'
import { runFullImport } from './full-import.ts'
import { diffRowToDatasetRow, type DatasetRow } from './transform.ts'
import { BATCH_SIZE, RNB_API_URL, describeError, isStopped } from './utils.ts'

const DAY_MS = 24 * 3600 * 1000
const MINUTE_MS = 60 * 1000

/**
 * Pauses between two attempts at downloading the diff. The RNB gateway answers 504 when the API
 * takes about a minute to start the answer, which happens on a large diff while the server is busy:
 * the attempts are spread over half an hour to get past that busy window.
 */
export const DIFF_RETRY_DELAYS_MS = [2 * MINUTE_MS, 5 * MINUTE_MS, 10 * MINUTE_MS, 15 * MINUTE_MS]

/**
 * Upper bound of the diff, read from its file name (`diff_<since>_<end>.csv`): the last modification
 * the API knows, which lags behind the request time. Null when the header is absent or unreadable.
 */
export const diffEndBound = (contentDisposition: string | undefined): string | null => {
  const match = /diff_[^"]*_([^_"]+)\.csv/.exec(contentDisposition || '')
  if (!match) return null
  const date = new Date(match[1])
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

const isRetryableDownloadError = (err: any): boolean => {
  const status = err?.status ?? err?.response?.status
  if (typeof status === 'number') return status >= 500 || status === 429
  // no status: network error or stream cut during the download
  return true
}

/**
 * Download the whole diff to a local file before applying it. Reading the HTTP stream while pushing
 * batches to data-fair would leave the RNB connection paused for a long time on a large diff (the
 * 2026-11 mass update was 1.4 million lines, 1.2 GB), and a cut connection would cost the whole run.
 * Returns the `content-disposition` header, which carries the upper bound of the diff.
 */
const downloadDiff = async (
  context: ProcessingContext<ProcessingConfig>,
  since: string,
  file: string,
  retryDelaysMs: number[]
): Promise<string | undefined> => {
  const { processingConfig, log, axios } = context
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await axios.get(`${RNB_API_URL}/diff/`, {
        params: { since, ...(processingConfig.fromEmail ? { from: processingConfig.fromEmail } : {}) },
        responseType: 'stream',
        maxRedirects: 5,
        timeout: 0
      })
      await pipeline(response.data, createWriteStream(file))
      return response.headers?.['content-disposition']
    } catch (err: any) {
      if ((err?.response?.status ?? err?.status) === 400) {
        throw new Error(`L'API RNB a refusé la date « ${since} » (diff limité à 6 mois). Un import complet est nécessaire pour repartir d'une base à jour.`)
      }
      if (!isRetryableDownloadError(err) || attempt >= retryDelaysMs.length || isStopped()) throw err
      const delay = retryDelaysMs[attempt]
      await log.warning(`Téléchargement du différentiel en échec (${describeError(err)}) — nouvelle tentative dans ${Math.round(delay / MINUTE_MS)} min (${attempt + 1}/${retryDelaysMs.length})`)
      await new Promise(resolve => setTimeout(resolve, delay))
    }
  }
}

export interface RunDiffOptions {
  /** Pauses between download attempts, overridden by the tests. */
  retryDelaysMs?: number[]
}

/**
 * Nightly sync: fetch the RNB diff since the last applied modification and upsert/delete the
 * matching lines. The diff CSV already carries every column of the dataset, so no per-building
 * detail call is needed.
 *
 * The diff is applied batch by batch while it is read, and the sync date is stored after each
 * batch: a large diff never sits in memory, and a run that stops midway resumes from its last
 * applied batch. Nothing can be skipped on resume: the diff is sorted by modification date, the
 * stored date is truncated to the millisecond and the API includes the lines at `since`, so the
 * lines sharing the last applied timestamp are only replayed (idempotent).
 */
export const runDiff = async (context: ProcessingContext<ProcessingConfig>, options: RunDiffOptions = {}): Promise<void> => {
  const { processingConfig, log, axios } = context
  const datasetId = processingConfig.datasetMode === 'update' ? processingConfig.dataset.id : undefined
  if (!datasetId) throw new Error('Jeu de données à mettre à jour manquant, enregistrez la configuration avant de lancer le traitement.')

  await log.step('Lecture du jeu de données')
  const dataset = await getDataset(axios, datasetId)
  if (dataset.extras?.rnbImporting) {
    await log.warning("Import initial incomplet détecté : reprise de l'import national complet")
    await runFullImport(context, { dataset, drop: true })
    return
  }

  const since = typeof dataset.extras?.rnbLastSync === 'string' && dataset.extras.rnbLastSync
    ? dataset.extras.rnbLastSync
    : new Date(Date.now() - DAY_MS).toISOString()

  const dir = await mkdtemp(path.join(context.tmpDir || tmpdir(), 'rnb-diff-'))
  try {
    await log.step(`Récupération du différentiel RNB depuis ${since}`)
    const file = path.join(dir, 'diff.csv')
    const contentDisposition = await downloadDiff(context, since, file, options.retryDelaysMs ?? DIFF_RETRY_DELAYS_MS)
    const size = (await stat(file)).size
    await log.info(`Différentiel téléchargé (${(size / 1024 / 1024).toFixed(1)} Mo)`)

    // an empty diff moves the sync date to the API's bound, never to the request time: a modification
    // the API publishes later with an earlier timestamp would be skipped
    const endBound = diffEndBound(contentDisposition)
    const noChangeSync = endBound && new Date(endBound) > new Date(since) ? endBound : since

    await log.step('Application du différentiel')
    const input = createReadStream(file)
    const parser = input.pipe(parse({ columns: true, delimiter: ',', quote: '"', relax_column_count: true, skip_empty_lines: true }))
    input.on('error', (err: Error) => parser.destroy(err))

    let total = 0
    let missing = 0
    let rejected = 0
    let ignored = 0
    let lastSync = ''

    // within a batch the last line seen for an id wins (data-fair must not get the same id twice in
    // one request); re-inserting keeps the map ordered by last occurrence. Batches are applied in
    // the order of the diff, so a later version of a building always overwrites an earlier one.
    let batch = new Map<string, DatasetRow>()
    const flush = async () => {
      if (!batch.size) return
      const rows = [...batch.values()]
      batch = new Map()
      // a missing or rejected line is logged by pushRows and must not block the sync: the date moves on
      const result = await pushRows(axios, dataset.id, rows, log)
      missing += result.missing
      rejected += result.rejected
      total += rows.length
      const timestamps = rows.map(row => row.modified_at).filter(Boolean).sort() as string[]
      if (timestamps.length && timestamps[timestamps.length - 1] > lastSync) {
        lastSync = timestamps[timestamps.length - 1]
        // persist after each batch: a crash resumes from the last applied modification, not from scratch
        await patchExtras(axios, dataset, { rnbLastSync: lastSync }, log)
      }
      await log.progress('Différentiel appliqué (%)', Math.min(100, Math.round(input.bytesRead / Math.max(size, 1) * 100)), 100)
    }

    for await (const record of parser as AsyncIterable<Record<string, string>>) {
      const row = diffRowToDatasetRow(record)
      if (!row) {
        ignored++
        continue
      }
      batch.delete(row.rnb_id)
      batch.set(row.rnb_id, row)
      if (batch.size >= BATCH_SIZE) {
        if (isStopped()) {
          await log.warning(`Traitement interrompu — ${total} modifications appliquées, reprise depuis ${lastSync || since} au prochain passage`)
          parser.destroy()
          return
        }
        await flush()
      }
    }
    await flush()
    if (ignored) await log.warning(`${ignored} lignes du différentiel ignorées (action inconnue)`)

    if (!total) {
      await patchExtras(axios, dataset, { rnbLastSync: noChangeSync }, log)
      await log.info('Aucune modification à appliquer')
      return
    }
    if (!lastSync) await patchExtras(axios, dataset, { rnbLastSync: noChangeSync }, log)
    await log.info(`${total} bâtiments mis à jour (créations, modifications et suppressions)${missing ? `, ${missing} déjà absent(s)` : ''}${rejected ? `, ${rejected} rejeté(s) par data-fair` : ''}`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
