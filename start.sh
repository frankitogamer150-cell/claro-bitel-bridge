#!/bin/bash
set -e
cd "$(dirname "$0")"

echo "[*] Instalando dependencias del puente..."
npm install

echo "[*] Instalando Chromium de Playwright..."
npx playwright install chromium || true

echo "[*] Iniciando puente en http://127.0.0.1:3001"
export PORT=3001
node server.js
