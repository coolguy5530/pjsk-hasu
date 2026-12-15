# pjsk-hasu: notes for agents

Link! Like! Love Live! (Hasunosora) members dancing Project Sekai's 3D MVs in the browser, like
uma.cleista.cc does with Uma Musume. Static site on GitHub Pages (`coolguy5530.github.io/pjsk-hasu/`),
Vite + React + three.js. Sister of `../hasu-web-reader` (read its CLAUDE.md and docs/ for how the Hasu
assets work). Plan: `~/.claude/plans/check-the-hasu-web-reader-sister-moonlit-taco.md`.

## Ground rules

- **Never pull from or reference hamproductions' `llll-card` bucket** (hasu-web-reader's rule holds here).
- **Game behaviour, not inventions.** Where the game has a behaviour, port it (read the decompile; PJSK:
  the 7.1.1 client's Il2Cpp dump, Hasu: hasu-web-reader's `data-inspect/client-dump*`). Where the two
  games have nothing to say (the PJSK→Hasu pose and face mapping), say so in a comment and keep it small.
- **Don't edit `src/vendor/hasu/`.** Those files are hasu-web-reader's, copied by `npm run sync-hasu`
  (`scripts/sync_hasu.py`, from its `origin/main` with `git show`, never touching that checkout). Change them
  there and sync. The script also copies `public/data/live_costumes.json` and writes a filtered
  `assetVersions.ts` (only `live/costume/`, `live/face`, …), so re-run it after costumes are re-uploaded.
- Ask before creating or pushing the GitHub repo, redeploying hasu-web-reader's signer or uploading to its
  bucket.
- Fetching from Cleista: one `curl -s --max-time 20 -A "Mozilla/5.0 Chrome/158" <url>` per file, never a
  crawl loop (Cloudflare 403s Python's default UA; unbounded fetches hang agents). The local mirror of
  uma.cleista.cc's code and sample data is `/tmp/uma-cleista/` (may be gone; rebuild the same way).

## Data

| What | Where (phase 1) |
| --- | --- |
| MV list, timelines, body/face/camera clips | `https://assets.cleista.cc/stage3d/mv/…` (Cleista's exports, CORS `*`); formats in `src/mv/format.ts` |
| PJSK reference bodies (rig only) | `…/stage3d/parts/body/<cc>/<nnnn>/<figure>/model.glb` (only the GLB's JSON chunk is read) |
| Song audio, jackets | `https://assets.cleista.cc/jp/music/{long,jacket}/…` (storage.sekai.best has the same files but 403s other sites' Referer) |
| Hasu costumes | hasu-web-reader's bucket `live/costume/<id>/`, `live/face/<id>_face.json`, through its signer (`VITE_ASSET_BASE_URL`); the signer allows `localhost`, `127.0.0.1` and `coolguy5530.github.io` |

Menus (`src/ui/`):
- `public/data/pjsk_songs.json` (`python3 -I scripts/build_song_meta.py`, committed): per song its music tags (the
  game's music-select unit filter), reading, credits, release date and vocal versions with singers, from the JP
  and EN servers' masterdata (Sekai-World's mirrors), plus character and unit names in both languages.
- PJSK unit icons (`unit_ts_<unitId>_penlight`) and character icons (`chr_ts_<id>`) are the game's sprites as
  sekai-viewer's repo keeps them (raw.githubusercontent.com, CORS `*`); Hasu face icons and costume thumbnails
  come from hasu-web-reader's bucket (`live/ui/face/`, `live/costume-thumb/`).
- JP / EN mode (`src/ui/i18n.tsx`): names from the masterdata above and the costume catalog's series names; the
  Hasu members' and units' Japanese names are written there (the 106th term's from lovelive-anime.jp).
- The costume picker is hasu-web-reader's (`CastEditor.tsx` layout, its vendored `costumePreview.ts` unchanged).
  `costumePreview.ts` imports `LiveStage` for types only: `src/vendor/hasu/live/LiveStage.ts` is a hand-written
  shim (the sync script skips it) and `MvStage` implements it (`lendRenderer`, `previewModel`).

Phase 3 replaces Cleista with our own exporter (official CDN bundles via hasu-web-reader's
`scripts/pjsk_fetch.py` on its `pjsk-cast-swap-port` branch, sampled in Unity) writing the same formats to a
new public bucket prefix `pjsk-mv/`.

Format facts (Cleista's exports): 30 fps; clip time = `(t − start) · timeScale + clipIn`, held at the edges;
`t = 0` is the start of the audio file, which leads in with `fillerSec` of filler. Body clips are local
pos/rot/scale per Unity bone path (`Position/PositionOffset/Hip/…`), already in glTF axes; a track of one
frame is constant. `Position` carries the formation in metres and is scaled to the dancer's height in metres
(the model is ~1 unit tall). Face clips are `BS_*` weights 0–100 (lip sync baked into `mouth_a/i/u/e/o`,
blinks in `eye_close`). Camera clips: pos/quat/fovDeg (vertical) for a camera looking along local +Z; a
cut (0.5 m / 20° / 5° between frames) holds the earlier frame.

## How a frame is drawn (`src/mv/`)

1. `referenceRig.ts`: the original dancer's PJSK skeleton (invisible) takes the body clip.
2. `transfer.ts`: each Hasu bone takes the PJSK bone's root-space rotation × a rest correction (uma.cleista.cc's
   `uma-retarget.js`; hasu-web-reader's `pjskRetarget.ts` is the same the other way). The hips keep the
   authored formation spot, their offset from it scaled to the member's own hip height.
3. `hasuPerformer.ts`: after the pose, the game's SubBoneController (twist/helper bones), FaceBonesCopier,
   and secondary hair/ribbon/skirt cloth physics (vendored `engine/cloth.ts`, MagicaCloth 2 on the game's own proxy topology, + `engine/castSwap/utjSpringBone.ts`,
   reading `live/cloth/<id>_cloth.json` from hasu-web-reader's bucket).
   Costumes load like hasu-web-reader's LiveStage (ASTC GLB where supported, UberToon materials).
4. `faceTransfer.ts`: PJSK face curves → the Hasu face's own controller (FaceRig): lip sync, blink, an
   expression slot picked from the PJSK cues (our mapping), gaze on the body eyes.
5. `mvCamera.ts`: the MV camera, or a free orbit camera. Its near / far are the game's main camera's (camera-render.json's
   `main` rig: 0.1 / 500 in every MV checked): the screen-space MeshFlare glows sit 0.1 m past the near plane, so their
   size follows it; the free camera's near is 0.05.

6. `stage/MvEnvironment.ts`: the MV's stage (`stage/stage.json` + `stage.glb`): materials as gamma-space basic
   materials (raw textures, lightmap × π to undo three's 1/π, no output colour conversion) lit as the game's
   shader/live programs do (pjsk.cleista.cc's stage-shader-programs.js has them recovered): Stage/LightMap* take
   2 × tex × lightmap × vertex colour, overlay-blended with `_SekaiAmbientLightColor`, × `_SekaiLightIntensity` ×
   `_SekaiAllLightIntensity`; Brightness/* × `_SekaiGlowLightIntensity` × all (their `_Intensity` feeds only the
   bloom target); the uniforms come from the AmbientLight light track (`ambientColor`, `intensity`,
   `glowIntensity`) and GlobalSettings `intensity`. Without the 2× and the ambient the stage is ~1.3–1.6× too dark.
   Brightness/Billboard-Transparent / -Add rebuild their quad around the object's origin in view space, facing the
   camera (their vertex programs: `_Scale` / `_Alpha` by how squarely the normal faces the camera, `_Axis`,
   `_FloatMeshDist` nearer in depth, collapsed at ~0 colour; Unity's object x is glTF's −x); PERFECT GREEN's lamps.
   (Effect prefabs on these shaders still draw flat: MvEffects has its own mesh shader.)
   Brightness/RimDark-Transparent / -Add: colour × (n·v)³ (v to the camera in object space), the Transparent one ×
   `_ColorTex` and collapsed at ~0 colour, the Add one premultiplied (虚無さん's light pillars). Universal Render
   Pipeline/Lit materials (placeholders: `lambert1`, `Lit`) change no frame in the MVs checked, so they're left as is.
   `_Color` and vertex colour only where the program reads them (USES_COLOR / NO_VERTEX_COLOR); the ColorMap shaders
   multiply in `_ColorTex` (second UV set, scrolled by `material._ColorTex_ST` tracks: a colour strip picking a
   light's colour, black = off), loaded into three's lightmap slot. Then
   the tracks played by `stage/tracks.ts` (Unity
   Timeline clip time, extrapolation, step/linear/cubic channels, Euler channels, crossfades), and the
   DirectionalLight light track as the members' toon light direction (it points at the light). Material tracks
   (`material._MainTex_ST.x`, `_LightMapTex_ST`, `_Color`, `_Intensity`) on per-renderer material copies; the
   `CameraDecoration` root on the MV camera 0.15 m ahead, scaled 0.15 · tan(fov/2) (Sekai.CameraDecoration
   Setup / LateUpdate; at the lens it would sit inside the near plane and vanish), and
   CopyTransform-of-`mainCam` nodes on the camera.
   `stage/controllers.ts`: the stage's light controllers (stage.json `controllers`): ShaderProperty colour × intensity
   as its renderer's `_Color` (animated by `color.*` / `intensity` tracks on its node; autoDisableRenderer hides it at
   alpha ~0), ShaderPropertyGroup overrides (switch tracks, the last override held), LookAtAxis nodes turned to the
   camera about one axis (beam cards); after pjsk.cleista.cc's mv-stage-controllers.js. Not played: controllerTracks.
   `stage/MvPost.ts`: the post effects from `stage/post.json` (Cleista's per-frame samples of the PostEffect
   tracks): MeshFlarePara glows (camera-facing textured quads at a world or screen spot, blended by mode; Killer's
   pink haze over the stage) and the UberPost grade (bloom → light overlay → saturation blur → saturation → LUT
   front/back), drawn through a render target while the stage is shown. The bloom is the game's native one
   (`stage/postBlur.ts`): a second, 256 px tall pass of the stage where the Brightness shaders write colour ×
   `_Intensity` × .5 (the programs' SV_Target2; Monitor without the .5, the brightness particles × .5) and everything else black (the members and props black too, hiding what's behind them), its mips on
   a sheet, a 7-tap blur, levels summed with gains 2 × intensity × scatterⁱ / (0.01 Σ scatterʲ), screen-blended
   (LegacyBloomTrack; intensity .5 between its clips). The saturation blur mixes a box-blurred copy of the frame in
   by `satAlpha` (Killer's .2: the soft haze). Depth of field (SekaiDofTrack, every MV): Cleista's depth-based pass,
   a 12-tap disc weighted by the thin-lens circle of confusion at the MV camera clip's `focusM` (focalLength mm,
   aperture; off on the free camera). The grade also takes ChromaticAberration, ScreenDistortion (waves or a scrolling
   noise texture), IncidentLight and Solarization; a finish pass (only when one is on) the Directional / radial blur,
   FadeOut's `fadeOutBeforeProp` and the Vignette; FadeOut's `fadeOut` / `fadeOutLerp` are blended quads over
   everything, the decoration included (Killer goes to black at 108 s, as the official video does). Formulas from
   pjsk.cleista.cc's mv-post-shaders.js, mv-post-extra-shaders.js, mv-post-math.js, mesh-flare-math.js,
   mv-native-bloom*.js.
   The camera decoration is drawn after the post effects, over the finished frame (post.json
   `cameraDecorationBoundary`: the game's default; before them only while an EnablePostEffectToCameraDecoration clip
   plays), so the haze / bloom / overlay don't wash its cards out.
   Height fog (`stage/heightFog.ts`, stage.json `heightFog`, after Cleista's mv-height-fog.js): a box drawn over the
   scene (back faces) fogging each pixel by the world position rebuilt from the scene's depth (height and distance
   ramps, value noise, distance colours, a shadow colour along the light), its HeightFogTrack clips blended along
   their curves; off outside every clip (レグルス's floor haze).
   Camera visibility (stage.json `cameraVisibility`, StageObjDrawCameraSelect): a node drawn by the main camera
   only, the sub camera only or both by its strongest clip (`env.cameraPass` around each render).
   Lens flares (`stage/lensFlares.ts`, stage.json `lensFlares`, after Cleista's mv-lens-flares.js): each source's
   atlas sprites along the line through the screen centre (camera space), faded by distance / angle / off-screen,
   boosted at the centre and edges, tinted by its setting (globalScale / Brightness / TintColor tracks) and control
   (the node's ShaderProperty), hidden where the scene's depth occludes the source; additive, before the post effects
   (レグルス's star glints). Water caustics (stage.json `waterCaustics`): the stage programs' overlay flipbook on
   Stage/LightMap(-Reflection), Brightness/LightMap and ColorMap, tiled over world XZ, masked by the normal's y,
   faded from the centre, its WaterCausticsProjector curves (#36: alpha .1 only from 80.7 s, a faint floor shimmer).
   Sub camera (`stage/subCamera.ts`, `camera-render.json`'s `sub` rig): the game renders it into a 1280 × 768
   texture, cleared to (0.73, 0.87, 1), that the monitors with imageType 1 show (center-cropped to 16:9); Killer's
   main monitor shows the equaliser / hearts set the effects build 50 m off stage (x ≈ 50), which the sub camera films.
   Monitors (stage.json `monitors`, after pjsk.cleista.cc's mv-monitor-feeds.js / mv-stage-details.js): each renderer's
   own material copies, played by its control tracks over its `controls` (imageType switches mid-song). The picture:
   imageType 0 the main camera's last finished frame (MvStage copies the canvas when such a monitor is on screen), 1
   the sub camera's, 2 its own texture as a sprite sheet (tileX × tileY frames at fps from `time`; Senbonzakura's
   pinwheel band). Over it the `_SubTex` LED dot screen (second UV set), fading out with the distance (× .05, at most
   .75); then (picture − baseColor) × brightness + baseColor, the glow, and a fade to fadeColor; `overrideIntensity`
   sets the bloom's `_Intensity`.
   Character light (`hasuPerformer.setLight`, our mapping): each member's toon output overlay-blended with her
   `Character<n>AmbientLight` colour (an insert's
   `…AmbientLight_insert`) and × its intensity × the all-light intensity, as PJSK's character shader does
   to its own colour (and uma.cleista.cc to Uma's); neutral (.5, 1) without the stage.
   Where the MV has their tracks (our mapping, the same way): Character<n>RimLight's rim added to her shaded colour
   before the ambient (the toon program's SekaiCharacterRimLight term as Cleista's toon-material.js recovers it:
   fresnel (10 − range) · log2(1 − n·v), the rim direction and lightInfluence, `_RimThreshold` .2, rimColor or
   shadowRimColor on the shadow side), and her outline passes' colour = outlineColor × a × (1 − blending) + lit ×
   blending (Character<n>AmbientLight's outline tracks, outlineLightColor).
7. `stage/MusicItems.ts`: the props (`music-items/items.json` + models): each a small rig on the performer's
   formation track at the size it was authored for (the PJSK dancer's height: the game's `height` adjustment), so
   it lines up with the reference rig; held parts (`HELD` node names) then move onto the member's hand / head
   (uma.cleista.cc's contact: the rigid move from the PJSK wrist to hers; guitars on the fretting hand, turned to
   the hand-to-hand line). Not yet: UV scroll, opacity, material curves, morphs, IK for the other hand.
8. `stage/MvEffects.ts`: the effects (`effects/effects.json` + `effects.glb`, `pjsk-3d-effects/1`): each timeline
   entry (not muted) puts its prefab under its binding while its clip plays (Live Effect tracks: the stage root;
   `StageDecoration0`/`L_More_01`-style stage nodes and `Character<n>` bones through MvStage's resolver, the latter on
   the reference rig; `MainCamera`/`mainCam` on the MV camera), restarting it; the prefab's meshes play its animation
   (transforms, active, renderer enabled, `_Color` / `_MainTex_ST` channels: Killer's `eff_0474_gr` floor and wall
   glows). Shuriken systems are evaluated statelessly from the clip time (seekable), after pjsk.cleista.cc's
   mv-effects-math.js: rate births at the cumulative emission's integer crossings and burst events per loop, randoms
   hashed from (seed, birth id, property) with the game's seed reset (seed 0: sibling systems coincide), prewarm, start
   delay, max-particles gate; Initial, Emission, Shape (all but mesh shapes), Velocity, Size, Rotation, Colour, Texture
   Sheet (grid mode), Limit Velocity (dampen + drag, stepped on the start speed), Birth / Death sub-emitters. One
   instanced draw per system and renderer mesh: billboards (view / facing / local / world, horizontal, vertical; min /
   max particle size), mesh particles, sorting fudge, per-slot blend / depth / cull; the effect shaders' product
   (texture × particle colour × `_Color` where the recovered GLSL reads them; Brightness/Add premultiplies,
   Soft-Transparent fades near the floor, Uber-Opaque alpha-clips; the Brightness ones × the stage's glow × all-light
   intensity, and colour × `_Intensity` into the bloom's brightness target), gamma space.
9. Inserts: extra copies of a dancer for some shots (`Character<n>_insert` in character-content's roster, with
   their own body/face clips under `character-clips/`), dressed and sized like their parent dancer (same
   character; the binding's n picks when two match). A performer is on stage while one of her
   CharacterOverrideTrack clips plays (character-content `tracks`; none = throughout), so an insert can swap in for
   her, at the clip's `characterPosition` (her reference rig's root moves there: PERFECT GREEN's inserts dance on sets
   10–90 m away while the main dancers sit out 2–59 s). An insert in her parent's costume is a clone of the parent's model (`clonePerformer`: own skeleton and
   materials, shared geometry and textures, freed with the last user), as the game makes one CharacterModel per
   CharacterInfo from the same prefab (CharacterNode.SetupAndBindCharacter → ModelUtility.CreateCharacterModel).
10. The MV's own dancer (`pjskPerformer.ts`, cast token `pjsk`, the picker's Original tile): her character-content
   `authoredAssembly` (Cleista's body + face parts: model.glb + model.json sidecar + WebP textures) drawn as
   pjsk.cleista.cc's loader.js assembles a character: the reference rig's pose copied bone by bone (same body prefab),
   the heel lift (OffsetValue onto PositionOffset), extra bones, constraints, the face chain copied from the body's,
   the face clip's BS_* curves on her own blendshapes, Toon-v3 / Eye-Base / Eye-Highlight and the outline hull
   (toon-material.js, outline.js; face SDF shadow by character-head-light-math.js), her springs on the vendored UTJ
   SpringBone port (sidecar components as its node extras; her height on the assembly's root so the springs scale),
   and the MV's character light as the program reads it natively. A male position cast `pjsk` at load keeps his own
   body and the male clip variant. Not yet: accessory parts, recolour packs, eyelash ghosts, eye-light tracks, hair
   shadow normal, fog.

Loading (MvStage.load, `ui/LoadPanel.tsx`; after pjsk.cleista.cc's player): MV data (bytes counted through
`MvSource.onBytes`), then the dancers, with the stage (post and effects with it) and props alongside, each model put on the GPU before it's
shown (`warmup.ts`: compileAsync, then texture uploads 24 ms per frame); a step quiet for 20 s is named as stalled,
the stage or props quiet for 20 s stop holding the song (they come in when ready); Skip stops holding. Costume
swaps load and warm the new one while the old one dances, then swap. The song autoplays when picked from the list
(a URL load waits for the play button).

Known gaps: the stage's own shaders; in the effects: Noise, Inherit Velocity, orbital / radial velocity, collision /
trigger / manual sub-emitters, trails, sprite-mode sheets, mesh emitter shapes (emit from the centre), world-space
simulation (simulated in local space), stretched billboards (drawn as view billboards), particle-system animation
channels, effect sprites, fog on effect materials; the monitors' `_BgTex` and character-atlas (many-character) feeds; penlights; the game's native
DOF (packed CoC) and native distortion route (effect distortion, #538); the stage shaders' fog and global spot
light; the characters' parts ambient, eye light, and their shadows (no drop
shadows, so SekaiGlobalCharacterShadowLight has nothing to place); members' glow in the
bloom (they draw black there); no CameraAdjustment for dancer heights;
male positions take a female reference body and the female clip
variant; props use unlit materials and can clip fuller Hasu skirts.

## Testing

- `npm run dev` (port 5174), open `http://localhost:5174/?mv=2` (ロキ, 5 dancers); `&t=<s>` starts at a time
  (the page keeps its own clock while paused: phones load no audio before a tap).
- Background dev servers started from the Claude session get stopped after a while. For a check, serve the
  build in the same command: `npm run build`, then `vite preview` in the background, open the page, screenshot,
  kill the server.
- Frames at exact song times, 1280 × 720: `node scripts/capture.mjs --url "http://localhost:5174/?mv=474&cast=…"
  --times 48.96,61.96 --out /tmp/frames` (needs the dev server, `npm run dev`: the dev handle `window.__mvStage` isn't in
  production builds; sandbox off). It starts headless Chrome with
  `--no-sandbox` (the session's sandbox stops Chrome's own), the GPU through ANGLE/Metal (SwiftShader is too slow), a
  normal user agent and the session's proxy (`HTTPS_PROXY`, which Chrome doesn't read by itself), waits for the MV to
  load and renders each time through `window.__mvStage`.
- A whole MV as a video with the song (60 fps / 1080p by default): `python3 -I scripts/render_mv.py --mv 3 --cast
  327d8.327h7.327e10.327f9.327i7 --out /tmp/teo/teo.mp4` (capture.mjs's `--from/--to/--fps` recording mode, then ffmpeg;
  dev server running, sandbox off). How to pick the MV, positions and costume codes: `.claude/skills/render-mv/SKILL.md`.
- **Never upload screenshots or captures to pxl.cl** (`meta pixelcloud`), or to any other image host. Keep them
  local (`/tmp/...`) and show them by path.
- Official video vs ours, side by side: `python3 -I scripts/compare_mv.py --mv 110 --video <YouTube id> --times 15,45
  --out /tmp/cmp-110` (finds the offset by audio, captures through capture.mjs, writes `grid.png`; the game's channel
  uploads each MV as "<title> / <unit>【3DMV】").
- The VS Code browser tool may be unavailable or hang. The booted iPhone 18 Pro simulator works: `xcrun simctl openurl <udid> <url>` and
  `xcrun simctl io <udid> screenshot <png>` (sandbox off).
- Source of truth: the official 3D MV recordings on the game's YouTube channel (playlist "3DMV"; pjsk.cleista.cc's
  song page links each under its 3DMV tab). sekai.best has no 3D MV video. The VS Code browser can't play YouTube;
  download with `SSL_CERT_FILE=/etc/ssl/cert.pem yt-dlp …` (sandbox off) into a fresh /tmp directory, then find the
  offset by cross-correlating its audio with the song's mp3 (Killer: our t = video t + 6.96 s; the videos cut most
  of the filler), and compare frames (ffmpeg) against screenshots at the matching times.
