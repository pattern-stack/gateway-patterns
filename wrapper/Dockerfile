FROM python:3.12-slim

WORKDIR /app
# jellyfish supplies metaphone + Jaro-Winkler for name variant resolution.
RUN pip install --no-cache-dir "fastapi==0.115.6" "uvicorn[standard]==0.34.0" \
    "httpx==0.28.1" "jellyfish==1.1.3"

COPY resolve.py .
COPY app.py .
COPY static ./static

ENV PORT=8090
CMD ["sh", "-c", "uvicorn app:app --host 0.0.0.0 --port ${PORT}"]
