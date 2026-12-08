#!/usr/bin/env bash
set -euo pipefail

CERT_DIR="$(cd "$(dirname "$0")" && pwd)"
BROKER_CN="${1:-localhost}"

echo "Generating GestureSync mTLS certificates in ${CERT_DIR} (CN=${BROKER_CN})..."

# 1. Certificate Authority (CA)
openssl genrsa -out "${CERT_DIR}/ca.key" 4096
openssl req -x509 -new -nodes -key "${CERT_DIR}/ca.key" -sha256 -days 3650 \
  -subj "/C=US/ST=CA/O=USC-EE250/CN=GestureSync-CA" \
  -out "${CERT_DIR}/ca.crt"

# 2. Mosquitto Broker Server Cert
openssl genrsa -out "${CERT_DIR}/server.key" 2048
openssl req -new -key "${CERT_DIR}/server.key" \
  -subj "/C=US/ST=CA/O=USC-EE250/CN=${BROKER_CN}" \
  -out "${CERT_DIR}/server.csr"

cat > "${CERT_DIR}/server.ext" <<EOF
subjectAltName = DNS:${BROKER_CN},DNS:localhost,DNS:mosquitto,IP:127.0.0.1
extendedKeyUsage = serverAuth
EOF

openssl x509 -req -in "${CERT_DIR}/server.csr" -CA "${CERT_DIR}/ca.crt" -CAkey "${CERT_DIR}/ca.key" \
  -CAcreateserial -out "${CERT_DIR}/server.crt" -days 825 -sha256 -extfile "${CERT_DIR}/server.ext"

# 3. Backend Client Cert
openssl genrsa -out "${CERT_DIR}/backend.key" 2048
openssl req -new -key "${CERT_DIR}/backend.key" \
  -subj "/C=US/ST=CA/O=USC-EE250/CN=gesturesync-backend" \
  -out "${CERT_DIR}/backend.csr"
openssl x509 -req -in "${CERT_DIR}/backend.csr" -CA "${CERT_DIR}/ca.crt" -CAkey "${CERT_DIR}/ca.key" \
  -CAcreateserial -out "${CERT_DIR}/backend.crt" -days 825 -sha256

# 4. ESP32-S3 Client Cert (PEM format for ESP-IDF mbedTLS)
openssl genrsa -out "${CERT_DIR}/esp32.key" 2048
openssl req -new -key "${CERT_DIR}/esp32.key" \
  -subj "/C=US/ST=CA/O=USC-EE250/CN=gesturesync-esp32" \
  -out "${CERT_DIR}/esp32.csr"
openssl x509 -req -in "${CERT_DIR}/esp32.csr" -CA "${CERT_DIR}/ca.crt" -CAkey "${CERT_DIR}/ca.key" \
  -CAcreateserial -out "${CERT_DIR}/esp32.crt" -days 825 -sha256

rm -f "${CERT_DIR}"/*.csr "${CERT_DIR}/server.ext"

echo "Done. Generated ca.crt, server.{crt,key}, backend.{crt,key}, esp32.{crt,key}."
