# Studio caption fonts

Poppins Regular, Medium, Bold and Italic and Outfit Regular and Bold are the original France94 website WOFF files. All other faces are Latin WOFFs from [Fontsource's static Google Fonts collection](https://github.com/fontsource/font-files/tree/935659fc758f37ed177e043756babbddab74271f/fonts/google). Each family directory contains its redistribution license. Filenames give the weight in hundreds, with an optional `i` for italic.

The editor and export worker resolve the same files through `scripts/lib/reel-font-catalog.ts`. Styles without a native italic use a shared slant. Single-weight and individually uploaded faces can use an extra stroke for bold. The legacy sans, serif and mono identifiers resolve to Arimo, Tinos and Cousine, and the condensed preset uses Arimo at 75% width.

This directory is public. Uploaded fonts belong in the private Studio storage bucket.
