from http.server import BaseHTTPRequestHandler
import json
import tempfile
from pathlib import Path

class handler(BaseHTTPRequestHandler):
    def do_GET(self):
        status = 200
        stage = 'pillow'
        try:
            from PIL import Image, ImageDraw, ImageFont
            stage = 'onnxruntime'
            import onnxruntime
            stage = 'rapidocr'
            from rapidocr import RapidOCR
            stage = 'inference'
            image = Image.new("RGB", (1000, 200), "white")
            font = ImageFont.load_default(size=48)
            ImageDraw.Draw(image).text((30, 40), "BILLED UNITS: 4250 kWh", font=font, fill="black")
            with tempfile.TemporaryDirectory() as folder:
                path = Path(folder) / "sample.png"
                image.save(path)
                result = RapidOCR()(str(path))
            recognized = " ".join(result.txts or [])
            passed = "4250" in recognized
            status = 200 if passed else 422
            payload = {"passed": passed, "sample": "synthetic bill", "recognized": recognized, "onnxruntime": onnxruntime.__version__}
        except Exception as exc:
            status = 500
            payload = {"passed": False, "stage": stage, "error_type": type(exc).__name__, "message": str(exc)[:500]}
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(json.dumps(payload).encode())
