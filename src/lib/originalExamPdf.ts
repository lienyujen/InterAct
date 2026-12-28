import { getDocument, GlobalWorkerOptions, OPS, Util, type PDFDocumentProxy, type PDFPageProxy } from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import openJpegUrl from 'pdfjs-dist/wasm/openjpeg.wasm?url'
import jbig2Url from 'pdfjs-dist/wasm/jbig2.wasm?url'
import colorProfileUrl from 'pdfjs-dist/wasm/qcms_bg.wasm?url'
import type { ExamFigure, OriginalExam } from '../../supabase/functions/_shared/original-exam'
import { parseOriginalExamPages, type OriginalExamPreview, type ParsedPage, type Line } from './originalExamParser'
import { originalExamText } from './originalExamText'
import { flattenVisualExam, mathNumberedPages, visualDraft, visualOriginalBlocks } from './visualOriginalExam'
export type { OriginalExamPreview } from './originalExamParser'

const pdfDecoders: Record<string, string> = { 'openjpeg.wasm': openJpegUrl, 'jbig2.wasm': jbig2Url, 'qcms_bg.wasm': colorProfileUrl }

class ExamBinaryDataFactory {
  async fetch({ kind, filename }: { kind: string; filename: string }) {
    const asset = kind === 'wasmUrl' && pdfDecoders[filename]
    if (!asset) throw new Error(`Unsupported PDF resource: ${filename}`)
    const url = new URL(asset, document.baseURI)
    if (url.protocol !== 'file:') {
      const response = await fetch(url)
      if (!response.ok) throw new Error(`Could not load PDF decoder ${filename}`)
      return new Uint8Array(await response.arrayBuffer())
    }
    // Chromium's fetch does not load local resources in the packaged app.
    return new Promise<Uint8Array>((resolve, reject) => {
      const request = new XMLHttpRequest()
      request.open('GET', url.href)
      request.responseType = 'arraybuffer'
      request.onload = () => request.response?.byteLength ? resolve(new Uint8Array(request.response)) : reject(new Error(`Empty PDF decoder ${filename}`))
      request.onerror = () => reject(new Error(`Could not load PDF decoder ${filename}`))
      request.send()
    })
  }
}

async function pageFigures(page: PDFPageProxy, visibleHeight: number): Promise<ExamFigure[]> {
  const viewport = page.getViewport({ scale: 1 })
  const operators = await page.getOperatorList()
  let matrix = [1, 0, 0, 1, 0, 0]
  const stack: number[][] = []
  const all: ExamFigure[] = []
  for (const [index, op] of operators.fnArray.entries()) {
    const args = operators.argsArray[index]
    if (op === OPS.save || op === OPS.paintFormXObjectBegin) {
      stack.push(matrix)
      if (op === OPS.paintFormXObjectBegin && args?.[0]) matrix = Util.transform(matrix, args[0])
    } else if (op === OPS.restore || op === OPS.paintFormXObjectEnd) {
      matrix = stack.pop() || matrix
    } else if (op === OPS.transform && args) {
      matrix = Util.transform(matrix, args)
    } else if (op === OPS.paintImageXObject || op === OPS.paintInlineImageXObject) {
      const points = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([x, y]) => viewport.convertToViewportPoint(
        matrix[0] * x + matrix[2] * y + matrix[4], matrix[1] * x + matrix[3] * y + matrix[5],
      ))
      const horizontal = points.map(([x]) => x / viewport.width)
      const vertical = points.map(([, y]) => y / viewport.height)
      const x = Math.max(0, Math.min(...horizontal))
      const y = Math.max(0, Math.min(...vertical))
      const width = Math.min(1, Math.max(...horizontal)) - x
      const height = Math.min(visibleHeight, Math.max(...vertical)) - y
      if (width >= 0.02 && height >= 0.02) all.push({ x, y, width, height })
    }
  }
  return all.slice(0, 40)
}

async function readPages(pdf: PDFDocumentProxy, locale: string) {
    if (pdf.numPages > 30) throw new Error(originalExamText(locale).pageLimit)
    const pages: (ParsedPage & { positioned: { text: string; x: number; y: number; width: number }[] })[] = []
    for (let number = 1; number <= pdf.numPages; number += 1) {
      const page = await pdf.getPage(number)
      const viewport = page.getViewport({ scale: 1 })
      const content = await page.getTextContent()
      const lines: Line[] = []
      const positioned: typeof pages[number]['positioned'] = []
      for (const part of content.items) {
        if (!('str' in part) || !part.str.trim()) continue
        const [x, y] = viewport.convertToViewportPoint(part.transform[4], part.transform[5])
        const value = part.str.normalize('NFKC').trim()
        positioned.push({ text: value, x: x / viewport.width, y: y / viewport.height, width: part.width / viewport.width })
        const existing = lines.find(line => Math.abs(line.y * viewport.height - y) < 2)
        if (existing) existing.text += ' ' + value
        else lines.push({ text: value, x: x / viewport.width, y: y / viewport.height })
      }
      lines.sort((left, right) => left.y - right.y)
      pages.push({ number, width: viewport.width, height: viewport.height, lines, positioned })
    }
    return pages
}

function visualColumns(pages: Awaited<ReturnType<typeof readPages>>, sideBySide: boolean) {
  return pages.map(page => {
    const columns = sideBySide ? [0, 1] : [0]
    return { number: page.number, columns: columns.map(col => {
      const rows: { y: number; values: typeof page.positioned }[] = []
      for (const part of page.positioned) {
        if (sideBySide && Number(part.x >= .5) !== col) continue
        const row = rows.find(line => Math.abs(line.y - part.y) * page.height < 2)
        if (row) row.values.push(part)
        else rows.push({ y: part.y, values: [part] })
      }
      return rows.sort((a, b) => a.y - b.y).map(row => {
        const values = row.values.sort((a, b) => a.x - b.x)
        const characters = values.flatMap(part => [...part.text].map((text, at) => ({
          text, x: part.x + part.width * at / part.text.length,
        }))).filter(c => c.text.trim())
        let blanks = 0
        for (const [index, c] of characters.entries()) {
          if (c.text === '(' && characters[index + 1]?.text === ')' && characters[index + 1].x - c.x <= .12) blanks += 1
        }
        return { text: values.map(part => part.text).join(' '), x: values[0].x, y: row.y, blanks }
      })
    }) }
  })
}

export async function readOriginalExamPdf(bytes: ArrayBuffer, sourceFileId: string, answers?: ArrayBuffer, locale = 'zh-TW'): Promise<OriginalExamPreview> {
  GlobalWorkerOptions.workerSrc = workerUrl
  const options = { disableAutoFetch: true, useSystemFonts: true, useWorkerFetch: false, BinaryDataFactory: ExamBinaryDataFactory }
  const task = getDocument({ ...options, data: bytes })
  const keyTask = answers ? getDocument({ ...options, data: answers }) : null
  try {
    const [pdf, keyPages] = await Promise.all([task.promise, keyTask ? keyTask.promise.then(source => readPages(source, locale)) : []])
    const pages = await readPages(pdf, locale)
    const split = visualColumns(pages, true)
    const useVisual = mathNumberedPages(split)
    const sideBySide = split.some(page => page.columns.every(column =>
      column.some(line => /^[一二三四五六七八九十]+[、.]\s*/.test(line.text))))
    const visual = useVisual ? visualOriginalBlocks(sideBySide ? split : visualColumns(pages, false), sideBySide) : null
    const visualBlocks = visual?.blocks.length ? visual.blocks : undefined
    const { draft, groups, groupStarts, placements, visible, excludedPages, answerSeconds } = visual && visualBlocks
      ? { draft: visualDraft(originalExamText(locale).title, sourceFileId, visualBlocks), groups: [], groupStarts: [],
        placements: flattenVisualExam(visualBlocks).placements, visible: visual.visible, excludedPages: visual.excludedPages, answerSeconds: null }
      : parseOriginalExamPages(pages, sourceFileId, keyPages, locale)
    const images: OriginalExam['pages'] = []
    for (const [number, visibleHeight] of visible) {
      const page = await pdf.getPage(number)
      const viewport = page.getViewport({ scale: Math.min(2.25, 1600 / pages[number - 1].width) })
      const canvas = document.createElement('canvas')
      canvas.width = Math.ceil(viewport.width)
      canvas.height = Math.ceil(viewport.height)
      await page.render({ canvas, viewport }).promise
      if (visibleHeight < 1) {
        const context = canvas.getContext('2d')!
        context.fillStyle = '#fff'
        context.fillRect(0, Math.floor(canvas.height * visibleHeight), canvas.width, canvas.height)
      }
      const figures = visualBlocks ? [] : (await pageFigures(page, visibleHeight)).map(figure => {
        const center = figure.y + figure.height / 2
        const question = placements.findLastIndex(item => item.page === number && item.y <= center)
        const group = groupStarts.findLastIndex(start => start.page === number && start.y <= center)
        if (group >= 0 && (question < 0 || groupStarts[group].y > placements[question].y)) return { ...figure, group }
        if (question >= 0) return { ...figure, beforeItem: question }
        const following = placements.findIndex(item => item.page >= number)
        return { ...figure, beforeItem: following >= 0 ? following : placements.length - 1 }
      })
      images.push({ number, image: canvas.toDataURL('image/jpeg', 0.92), height: canvas.height, width: canvas.width,
        ...(figures.length ? { figures } : {}) })
      canvas.width = canvas.height = 0
    }
    const visualAnswerKey = visualBlocks && keyPages.flatMap(page => page.lines.map(line => line.text)).join('\n').slice(0, 12000)
    return { draft, layout: { groups, pages: images, items: placements }, excludedPages, answerSeconds, visualBlocks, visualAnswerKey }
  } finally {
    await Promise.all([task.destroy(), keyTask?.destroy()])
  }
}
