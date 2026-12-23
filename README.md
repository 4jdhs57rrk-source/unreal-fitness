# Unreal Fitness

Web-App für Krafttraining mit Rängen (Beginner bis Unreal) und Ernährung mit Kalorien und Makros.

- `index.html`: die ganze App, ohne Build-Schritt
- `manifest.webmanifest`, `sw.js`, Icons: Installation auf dem Home-Bildschirm und Offline-Betrieb
- `vendor/zxing.min.js`: Barcode-Erkennung, [ZXing](https://github.com/zxing-js/library) (Lizenz in `vendor/`)

## Veröffentlichen
GitHub: Settings → Pages → Deploy from a branch → `main`, `/ (root)`.

## Daten
Einträge liegen nur im Browser des Geräts. Unter „Ziele → Daten sichern und übertragen“ lassen sie sich kopieren.

## Barcode-Scanner
Die gescannte Nummer geht an [Open Food Facts](https://world.openfoodfacts.org) (Daten unter ODbL), sonst nichts.

## Freunde
Ohne Server: Jeder schickt seinen Stand als Code oder Link (`#f=…`). Enthalten sind Name, Gesamtrang, Trainingstage der letzten 30 Tage und Bestleistungen.

## KI
Die Nährwert-Schätzung nutzt die Claude API (Claude Haiku 5.5) mit einem eigenen Schlüssel, der in der App unter „Ziele“ eingetragen wird.
Er bleibt auf dem Gerät. Niemals einen Schlüssel in dieses Repository schreiben.

## Lokal starten
`python3 -m http.server` und dann `http://localhost:8000` öffnen.
