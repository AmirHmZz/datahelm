# DataHelm logos

These assets come from the original generated **03 — Cluster Helm** board in `source/option-3-board.png`. The approved artwork has the lowercase **datahelm** wordmark and green terminal dot. The login screen, dashboard sidebar, and repository README use the transparent dark and light SVG logos.

| File                                      | Purpose                                                                                 |
| ----------------------------------------- | --------------------------------------------------------------------------------------- |
| `datahelm-dark.png`, `datahelm-light.png` | Original dark/light artwork, losslessly cropped from the generated board.               |
| `datahelm-dark.svg`, `datahelm-light.svg` | Matching vector versions, including the original letterforms and dot as outlined paths. |
| `datahelm-monochrome.svg`                 | Complete monochrome vector logo.                                                        |
| `logo-mark.png`, `logo-mark.svg`          | Original standalone helm emblem, in PNG and vector form.                                |
| `favicon.svg`                             | Square browser icon with a geometrically drawn helm and transparent corners.            |
| `favicon.png`                             | Original app icon crop from the board.                                                  |
| `source/option-3-board.png`               | Original generated design board, preserved unchanged.                                   |
| `archive/`                                | Earlier reconstructed and screenshot-based assets, retained for reference.              |

SVGs use the project's mint, green, charcoal, and off-white palette. The logo contours are traced from the approved original, and PNGs retain the original artwork's colors and texture.

To recreate the board crops and traced logos:

```powershell
uv run scripts/prepare-logo-assets.py
```

The script declares its Pillow, NumPy, and VTracer dependencies inline. Raster crops are lossless; the SVG exporter fits smooth curves to the original artwork's contours.
