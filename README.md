# Unreal Fitness

Web-App für Krafttraining mit Rängen (Beginner bis Unreal) und Ernährung mit Kalorien und Makros.

- `index.html`: die ganze App, ohne Build-Schritt
- `manifest.webmanifest`, `sw.js`, Icons: Installation auf dem Home-Bildschirm und Offline-Betrieb
- `vendor/zxing.min.js`: Barcode-Erkennung, [ZXing](https://github.com/zxing-js/library) (Lizenz in `vendor/`)
- `lebensmittel.txt`: 7.140 Lebensmittel mit Nährwerten je 100 g für die Suche, gekürzt aus: Max Rubner-Institut (2025): Bundeslebensmittelschlüssel (BLS), Version 4.0, [blsdb.de](https://www.blsdb.de), [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Portionsgrößen und Koffein sind ergänzt

## Veröffentlichen
GitHub: Settings → Pages → Deploy from a branch → `main`, `/ (root)`.

## Daten
Einträge liegen nur im Browser des Geräts. Unter „Ziele → Daten sichern und übertragen“ lassen sie sich kopieren.

## Barcode-Scanner
Die gescannte Nummer geht an [Open Food Facts](https://world.openfoodfacts.org) (Daten unter ODbL), sonst nichts. Bei „Produkte aus dem Supermarkt suchen“ geht der Suchbegriff dorthin.

## Freunde
In der Web-App hat jeder einen 4-stelligen Code und wählt selbst, was er teilt: Rang, Bestleistungen, Trainingstage, Ausdauer. Essen und Körpergewicht werden nie geteilt. In der Version auf claude.ai schickt jeder seinen Stand als Code oder Link (`#f=…`).

Beim Team-Boss sehen alle im Team Namen und Schaden der anderen, auch wenn sie nicht direkt befreundet sind. Der Schaden wird je Monat auf dem Server gespeichert und spätestens beim Anlegen eines neuen Teams zwei Monate später gelöscht.

## Widgets
Unter Profil → Widgets lässt sich eine 8-stellige Nummer holen, mit der ein Widget den eigenen Stand lesen kann (`/widget?n=…&k=tag|woche|freunde`). Auf dem Server liegen dafür Prozente, erledigte Aufgaben, Boss-Stand, Münzen, Trainingstage und Rang, keine Mengen und kein Gewicht. Das Freunde-Widget bekommt Namen, Rang und Trainingstage der Freunde, soweit sie sie teilen. Ausschalten löscht alles davon sofort, nach 180 Tagen ohne Öffnen kann es ebenfalls gelöscht werden. Die Boss-Bilder dafür liegen in `boss/`.

## KI
Die Nährwert-Schätzung nutzt die Claude API (Claude Haiku 5.5) mit einem eigenen Schlüssel, der in der App unter „Ziele“ eingetragen wird.
Er bleibt auf dem Gerät. Niemals einen Schlüssel in dieses Repository schreiben.

## Lokal starten
`python3 -m http.server` und dann `http://localhost:8000` öffnen.

## Freunde-Server

`server/worker.js` ist ein kleiner Cloudflare Worker für 4-stellige Freundescodes, Anfragen und den freiwillig geteilten Stand.

1. Im [Cloudflare-Dashboard](https://dash.cloudflare.com) unter **Workers & Pages** eine neue Anwendung anlegen und dieses Repository importieren.
2. Projektname `unreal-fitness`, Build-Befehl leer lassen, Deploy-Befehl `npx wrangler deploy`.
3. Die angezeigte Adresse mit `/api` am Ende in `index.html` bei `const API` eintragen. Solange dort nichts steht, laufen Freunde über verschickte Codes.

Derselbe Server verschickt die Erinnerungen per Push (`server/push.js`): Essen, Training, Vitamine, Wasser, Kreatin, Freundschaftsanfragen, Rangliste. Was an Vitaminen fehlt, setzt das Handy selbst in die Nachricht ein. Er kennt dafür nur Uhrzeiten, Trainingstage und ob heute schon etwas eingetragen ist. Jeder Push auf `main` aktualisiert ihn.
