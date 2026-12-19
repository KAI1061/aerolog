# Credits

## Demo photography

The five sample photographs bundled under `public/assets/samples/` are the project owner's own plane-spotting photographs. They are included only to demonstrate this personal archive and should not be redistributed as stock photography.

| File | Aircraft |
| --- | --- |
| `user-01.jpg` | B-2447 · Boeing 747-400 · SZX |
| `user-02.jpg` | B-2447 · Boeing 747-400 · SZX |
| `user-03.jpg` | A7-BFK · Boeing 777F · SZX |
| `user-04.jpg` | N580UP · Boeing 747-400 · SZX |
| `user-05.jpg` | B-919A · COMAC C919-100STD · XMN |

The sample metadata (airline, registration, time, spot, etc.) is supplied by the owner for demonstration. All sample records are clearly marked and can be removed in one click.

## Type and icons

The interface uses system fonts only. Icons are original inline SVG paths drawn for this project.

## EXIF parser

`public/vendor/exifr.esm.mjs` is the browser ESM build of [exifr](https://github.com/MikeKovarik/exifr) 7.1.3, vendored locally so the app does not depend on a CDN. It is distributed under the MIT License; the license text is kept in `public/vendor/exifr.LICENSE`.

## ZIP encoder / decoder

`public/vendor/fflate.esm.mjs` is the browser ESM build of [fflate](https://github.com/101arrowz/fflate) 0.8.2, vendored locally for browser-side ZIP backups and bounded decompression. It is distributed under the MIT License; the license text is kept in `public/vendor/fflate.LICENSE.txt`.
