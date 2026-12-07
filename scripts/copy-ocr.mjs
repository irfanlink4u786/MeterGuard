// Copies the OCR engine (tesseract.js worker + WebAssembly core) and the English model into public/ocr,
// so scanned bills are read entirely from this site without an outside CDN. Runs before every build.
import { cpSync, mkdirSync, readdirSync } from 'node:fs';
const out = 'public/ocr';
mkdirSync(out + '/lang', { recursive: true });
cpSync('node_modules/tesseract.js/dist/worker.min.js', out + '/worker.min.js');
for (const f of readdirSync('node_modules/tesseract.js-core')) if (/lstm\.wasm\.js$/.test(f)) cpSync('node_modules/tesseract.js-core/' + f, out + '/' + f);
cpSync('node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz', out + '/lang/eng.traineddata.gz');
// pdf.js worker at a fixed address, so a new deployment does not break a bulk upload already running.
mkdirSync('public/pdf', { recursive: true });
cpSync('node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs', 'public/pdf/pdf.worker.min.mjs');
console.log('OCR files copied to ' + out);
