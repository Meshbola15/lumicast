#!/bin/sh
# Generate a local HTTPS certificate so phones on the same Wi-Fi can use the camera.
# Phones will still show a certificate warning (they don't trust your mkcert CA);
# tap through it once ("Advanced → Proceed" / "Show details → visit this website").
set -e
cd "$(dirname "$0")/.."
mkdir -p .certs
IP=$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || hostname -I 2>/dev/null | awk '{print $1}')
HOST=$(hostname -s 2>/dev/null || hostname)
mkcert -key-file .certs/key.pem -cert-file .certs/cert.pem localhost 127.0.0.1 ::1 ${IP} "${HOST}.local"
echo
echo "Certificate written to .certs/. Start the dev server with: npm run dev"
echo "Then open on your phone: https://${IP}:5173/receive.html"
