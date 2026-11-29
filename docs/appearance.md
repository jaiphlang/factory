# Appearance

**Summary.** The colour theme and page background are set under Appearance on Settings, kept in this browser only, not in the ledger or `factory.json`.

The colour theme (light or dark) and the page background gradient are set under Appearance. Each theme has its own gradient (`localStorage` keys `jaiph-theme`, `jaiph-background` for light, and `jaiph-background-dark` for dark); invalid stored values are ignored and that theme's default shows. Instead of the gradient you can choose an image file (up to 15 MB) under Appearance; it is downscaled to at most 1920×1080, re-encoded as JPEG and kept in this browser (`jaiph-background-image`, both themes), shown fixed under a light veil. The Fill menu next to the picker sets the layout: Fill (cover, the default), Fit, Stretch, Mosaic (tiled at natural size) or Center; it is kept as `jaiph-background-image-mode`, an unknown value means Fill, and Remove clears it. Remove brings the gradient back; a file that is not an image, is too large or does not fit in storage is rejected with a message and the current background stays.

Colours: [Visual guide](visual-guide.md). Keys and other Settings: [Configuration](configuration.md).
