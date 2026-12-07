# Storybook image fixtures

The 12 landscape images and their thumbnail variants are local copies from Unsplash. Their original image identifiers and download recipe are preserved in `../scripts/fetch-fixtures.py`.

These files are used by Storybook and browser tests only. The shipping app does not include or request them. The distinct-image benchmark generates synthetic variants in an isolated browser from these local sources; it does not upload images.

The Pixierge logo in `../public/logo.png` was reused from the existing pixierge-java frontend, as requested by the owner.
