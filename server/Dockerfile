# Debian 12 pinned so the library names below stay valid.
FROM python:3.12-slim-bookworm AS chrome
# chrome-headless-shell from Chrome for Testing (Chrome 140, the build Playwright 1.55 used). Its binary
# is 120 MB smaller than Playwright's; only the en-US locale is kept.
ARG CHROME_VERSION=140.0.7339.207
ARG CHROME_SHA256=39fcb6acdf442e5560bc3cdd6ec0a7b3174998a9761f391c156a4d26df5a0b19
ADD --checksum=sha256:${CHROME_SHA256} \
    https://storage.googleapis.com/chrome-for-testing-public/${CHROME_VERSION}/linux64/chrome-headless-shell-linux64.zip /chrome.zip
RUN python -m zipfile -e /chrome.zip /opt \
 && mv /opt/chrome-headless-shell-linux64 /opt/chrome \
 && chmod +x /opt/chrome/chrome-headless-shell \
 && find /opt/chrome/locales -type f ! -name en-US.pak -delete \
 && rm -f /opt/chrome/*.deps /opt/chrome/ABOUT

FROM python:3.12-slim-bookworm AS app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 DATA_DIR=/data TZ=Asia/Bangkok \
    CHROME_BIN=/opt/chrome/chrome-headless-shell
WORKDIR /srv

# Only what the headless shell needs (no X server, no font packages: layouts get Sarabun
# embedded, DejaVu covers the rest), plus libraqm for Thai in the Pillow fallback renderer.
# Kept small on purpose: the full `playwright install --with-deps` image was 2.2 GB.
RUN apt-get update && apt-get install -y --no-install-recommends \
      libraqm0 libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 libxkbcommon0 \
      libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libasound2 libpango-1.0-0 libcairo2 \
      libdbus-1-3 libxshmfence1 fonts-dejavu-core \
 && rm -rf /var/lib/apt/lists/*
COPY --from=chrome /opt/chrome /opt/chrome
# Fail the build, listing them, if the shell needs a library the image lacks.
RUN ! ldd /opt/chrome/chrome-headless-shell | grep "not found"
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY x4hub ./x4hub
RUN useradd --uid 1000 --create-home app && mkdir -p /data && chown app /data
USER app
VOLUME /data
EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/health', timeout=4)"

CMD ["uvicorn", "x4hub.app:app", "--host", "0.0.0.0", "--port", "8000"]

# CI only (docker build --target test): the tests run inside the real image, Chrome included.
FROM app AS test
USER root
RUN pip install --no-cache-dir pytest
COPY tests ./tests
RUN python -m pytest -q tests

# The image itself (the default target).
FROM app
