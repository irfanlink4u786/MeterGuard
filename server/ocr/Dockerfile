FROM python:3.12-slim-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends libxcb1 libgomp1 libgl1 libglib2.0-0 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
RUN pip install --no-cache-dir rapidocr==3.4.2 onnxruntime==1.20.1 pillow==11.1.0
COPY api/ocr-smoke.py /app/smoke.py
RUN python -c "from rapidocr import RapidOCR; import onnxruntime"
RUN useradd --create-home ocr
USER ocr
ENV PORT=8080
EXPOSE 8080
CMD ["python", "-c", "import os; from http.server import HTTPServer; from smoke import handler; HTTPServer(('0.0.0.0', int(os.environ.get('PORT', '8080'))), handler).serve_forever()"]
