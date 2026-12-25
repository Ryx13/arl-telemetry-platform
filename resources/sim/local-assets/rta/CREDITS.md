# RTA image asset credits

Each asset in this directory is derived from the image listed below (`rta.typ`, Appendix A).
Every `meta.json` repeats its credit, licence and source.

**Modification note (applies to every asset):** Modified from the original: cropped to square,
resized, converted to greyscale / split into channels, contrast-stretched, normalised, noise added.

These assets are used for university teaching. No institution's logo is used, and no endorsement
by NASA, ESA, ESO, NRAO, SARAO or the Smithsonian is implied.

The owner's `docs/resources/rta-images/` holds web-size previews of the same releases; the assets
here were built from the full-size originals.

| Asset | Target | Source | Credit | Licence |
|---|---|---|---|---|
| `m87-core` | `tgt-vir` | First Image of a Black Hole, ESO eso1907a (10 April 2019), <https://www.eso.org/public/images/eso1907a/> | EHT Collaboration. | CC BY 4.0 |
| `sgr-a-star` | `tgt-sga` | First image of our black hole, ESO eso2208-eht-mwa (12 May 2022), <https://www.eso.org/public/images/eso2208-eht-mwa/> | EHT Collaboration. | CC BY 4.0 |
| `meerkat-gc` | `tgt-gcm` | The 1.28 GHz MeerKAT Galactic Center Mosaic, data release v1.0 (SARAO, 10 January 2022), file `MeerKAT_Galactic_Centre_1284MHz-StokesI.fits`, <https://doi.org/10.48479/fyst-hj47> | Heywood et al. (2022), "The 1.28 GHz MeerKAT Galactic Center Mosaic", ApJ 925, doi:10.3847/1538-4357/ac449a; data doi:10.48479/fyst-hj47. "The MeerKAT telescope is operated by the South African Radio Astronomy Observatory, which is a facility of the National Research Foundation, an agency of the Department of Science and Innovation." | **CC BY-NC 4.0** |
| `eagle-pillars` | `tgt-egl` | Webb Takes a Stunning, Star-Filled Portrait of the Pillars of Creation (Cropped), ESA/Webb weic2216a (19 October 2022), <https://esawebb.org/images/weic2216a/> | NASA, ESA, CSA, STScI; J. DePasquale, A. Koekemoer, A. Pagan (STScI). | CC BY 4.0 |
| `hudf` | `tgt-udf` | Hubble sees galaxies galore: Hubble Ultra Deep Field, ESA/Hubble heic0406a (9 March 2004), <https://esahubble.org/images/heic0406a/> | NASA, ESA, and S. Beckwith (STScI) and the HUDF Team. | CC BY 4.0 |
| `crab` | `tgt-crb` | Most detailed image of the Crab Nebula, ESA/Hubble heic0515a (1 December 2005), <https://esahubble.org/images/heic0515a/> | NASA, ESA and Allison Loll/Jeff Hester (Arizona State University). Acknowledgement: Davide De Martin (ESA/Hubble). | CC BY 4.0 |
| `cas-a` | `tgt-cas` | Cassiopeia A, Chandra X-ray image, 2002 release 0237, <https://chandra.harvard.edu/photo/2002/0237/> (`0237_xray.tif`) | NASA/CXC/SAO. | No copyright asserted (NASA media guidelines) |
| `cen-a` | `tgt-cen` | Centaurus A in Radio (VLA, 4.9 GHz), <https://public.nrao.edu/gallery/centaurus-a-in-radio/> | NRAO/AUI/NSF/Univ. Hertfordshire/M. Hardcastle. | CC BY 4.0 (NRAO media use policy) |
| `orion` | `tgt-ori` | Hubble's sharpest view of the Orion Nebula, ESA/Hubble heic0601a (11 January 2006), <https://esahubble.org/images/heic0601a/> (publication JPEG) | NASA, ESA, M. Robberto (Space Telescope Science Institute/ESA) and the Hubble Space Telescope Orion Treasury Project Team. | CC BY 4.0 |
| `vela` | `tgt-vel` | The Vela supernova remnant imaged by the VLT Survey Telescope, ESO eso2214a (31 October 2022), <https://www.eso.org/public/images/eso2214a/> (publication JPEG) | ESO/VPHAS+ team. Acknowledgement: Cambridge Astronomical Survey Unit. | CC BY 4.0 |
| `lmc` | `tgt-lmc` | "Capturing candyfloss clouds", ESA/Hubble Picture of the Week potw2519a (12 May 2025), https://esahubble.org/images/potw2519a/ (Hubble WFC3, optical) | ESA/Hubble & NASA, C. Murray. | CC BY 4.0 |

## Licence notes

- **`meerkat-gc` is CC BY-NC 4.0.** It is fine for internal university teaching, but it must never
  ship in anything sold or commercially sponsored. If the simulator is given an open-source
  licence, exclude this asset from it and keep this notice.
- **`cen-a`** is published under the NRAO media policy (CC BY 4.0), but its credit names an outside
  scientist, so it is low risk rather than certain. Confirm with outreach@nrao.edu before wider use.
- `tgt-for` (Fornax A) and `tgt-pks` (PKS 1934-638) have no asset; the RTA uses its procedural
  field for them.

## Rebuilding

The source images are not committed. Download them into `deploy/assets-src/<asset_id>/` (one empty
folder per image), then run `sh deploy/assets/build-rta-assets.sh`. The script records the crop,
mode and stretch used for each asset.
