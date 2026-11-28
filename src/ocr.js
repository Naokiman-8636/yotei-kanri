// 写真・PDFの文字認識。処理はすべてブラウザ内で行い、画像やPDFは外部に送らない。
// 初回だけ、認識エンジン（tesseract.js）と日本語データ、PDF読み込み（pdf.js）をCDNから取得する。
// 取得したものはブラウザにキャッシュされ、2回目以降はオフラインでも使える。

const TESSERACT_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';
const PDFJS_URL = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';
const PDFJS_WORKER_URL = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
const MAX_PDF_PAGES = 5;

const loaded = new Map();
function loadScript(src) {
  if (!loaded.has(src)) {
    loaded.set(src, new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.onload = resolve;
      s.onerror = () => { loaded.delete(src); reject(new Error('読み込みに失敗しました（ネットワークを確認してください）')); };
      document.head.appendChild(s);
    }));
  }
  return loaded.get(src);
}

let workerPromise = null;
async function getWorker(onProgress) {
  if (!workerPromise) {
    workerPromise = (async () => {
      await loadScript(TESSERACT_URL);
      return window.Tesseract.createWorker('jpn', 1, {
        logger: (m) => currentLogger?.(m),
      });
    })().catch((e) => { workerPromise = null; throw e; });
  }
  currentLogger = onProgress ? (m) => onProgress(describe(m)) : null;
  return workerPromise;
}
let currentLogger = null;

function describe(m) {
  const pct = Math.round((m.progress || 0) * 100);
  const map = {
    'loading tesseract core': '認識エンジンを準備中',
    'initializing tesseract': '認識エンジンを準備中',
    'loading language traineddata': '日本語データを読み込み中（初回は少し時間がかかります）',
    'initializing api': '準備中',
    'recognizing text': '文字を読み取り中',
  };
  return { label: map[m.status] || m.status, pct };
}

/** 大きすぎる写真は縮小し、白黒にして認識しやすくする */
async function prepareImage(file) {
  const bitmap = await createImageBitmap(file);
  const maxSide = 2400;
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  const ctx = canvas.getContext('2d');
  ctx.filter = 'grayscale(1) contrast(1.2)';
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return canvas;
}

async function recognize(image, onProgress) {
  const worker = await getWorker(onProgress);
  const { data } = await worker.recognize(image);
  return data.text || '';
}

async function pdfToText(file, onProgress) {
  onProgress?.({ label: 'PDFを開いています', pct: 0 });
  await loadScript(PDFJS_URL);
  const pdfjs = window.pdfjsLib;
  pdfjs.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL;
  const pdf = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
  const pages = Math.min(pdf.numPages, MAX_PDF_PAGES);

  // まず文字データが埋め込まれていないか確認（ワープロで作ったPDFならOCR不要）
  let text = '';
  for (let i = 1; i <= pages; i++) {
    const page = await pdf.getPage(i);
    const content = await page.getTextContent();
    let lastY = null;
    for (const item of content.items) {
      const y = item.transform?.[5];
      if (lastY !== null && Math.abs(y - lastY) > 2) text += '\n';
      text += item.str;
      lastY = y;
    }
    text += '\n';
  }
  if (text.replace(/\s/g, '').length >= 20) return { text, method: 'pdf-text' };

  // 画像だけのPDF（スキャン）はページを画像にしてOCR
  let ocr = '';
  for (let i = 1; i <= pages; i++) {
    const page = await pdf.getPage(i);
    const viewport = page.getViewport({ scale: 2 });
    const canvas = document.createElement('canvas');
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
    ocr += await recognize(canvas, (p) => onProgress?.({ label: `${i}/${pages}ページ目：${p.label}`, pct: p.pct })) + '\n';
  }
  return { text: ocr, method: 'ocr' };
}

/**
 * @param {File} file 画像またはPDF
 * @param {(p:{label:string,pct:number})=>void} [onProgress]
 * @returns {Promise<{text:string, method:'ocr'|'pdf-text'}>}
 */
export async function fileToText(file, onProgress) {
  if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)) return pdfToText(file, onProgress);
  onProgress?.({ label: '画像を準備中', pct: 0 });
  const image = await prepareImage(file);
  return { text: await recognize(image, onProgress), method: 'ocr' };
}
