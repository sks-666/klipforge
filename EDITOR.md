# KlipForge clip editor

Open a project and choose **Edit** beside a clip. On phones, tap **Settings** or **Edit clip** for the inspector. Save writes the timeline. The main Export button also replaces the project's rendered MP4. Choose **Encoding & exchange → Render and download copy** for a separate file. Work on a trusted local network.

## A first edit

1. In **Sequence & delivery**, choose a frame size and fps. Select **Safe margins** to see 5% and 10% guides. Enable a proxy for lighter source playback. This makes a cached 30 fps H.264 preview up to 640 pixels on its longest edge. Switch back to original for exact frame checks. Export always resolves the original available source.
2. Upload media to the vault. Assign bins in an item's menu. Use Favorites to collect selects. **Append stringout** adds filtered videos in reverse vault order. There is no fixed duration limit. A sequence supports 80 base segments.
3. **A-roll** inserts footage at the playhead. **Overwrite** keeps later cuts in place. **B-roll** covers the picture while the story audio continues. **Put on top** creates an overlay and can also add sound.
4. Use the arrow keys to step frames, B to split, I and O to mark a range, X to remove the marked range, and Q or W to trim. Select a V1 shot for Roll, Slip, Slide, speed, transitions and audio cuts. Roll moves the preceding cut. Slide adjusts the surrounding shots.
5. To make a J-cut, trim the incoming shot so there is earlier audio available. Select that shot and choose **J-cut**. For an L-cut leave extra media after the previous shot and select **L-cut** on the incoming shot. Adjust the offset while watching the A1 boundary. Straight splits of continuous media sound identical until you change the source timing. The maximum overlap is five seconds and less than half the adjacent shot.
6. Add a lower third, then select its caption to edit the text. Use the picture lock stage to prevent ordinary timeline edits while adjusting the mix or grade. Switch to Fine cut to resume editing. This is an editor guard, not an access restriction.

## Sync, color and audio

- **Sync & multicam** aligns a vault recording with the first normal-speed source shot. It compares up to 60 seconds of audio over ±20 seconds in 20 ms steps. Review the offset before adding an angle or external audio. Positive offsets skip the beginning of the recording. Switching replaces later camera switches from the playhead onward, with A1 continuing. Recheck sync after changing the base edit. No timecode metadata or clock drift correction.
- **Color correction & grading** adjusts the composite before titles. Start with exposure, contrast and warmth, then set saturation and hue. The preview and scopes are approximate. A normalized .cube file up to 17 points per axis and 400 KB applies on export. Rec.709 sets the output matrix and SDR tags. Use the separate RAW importer for supported camera frames. Log decoding and HDR tone mapping are unavailable.
- Select a sound to set clip gain and mark levels at the playhead. Master EQ, denoise, compression, single-pass LUFS targeting, volume and peak limiting apply at export. The target is measured before final volume. The two WAV groups and embedded AAF are pre-master A1 and A2–4, not isolated instruments or speakers.

## Output and compatibility

- H.264 MP4 is the main output. H.264 MKV, HEVC MP4, DNxHR HQ MOV, ProRes 422 HQ MOV, WAV and audio AAF are additional files. Custom bitrate applies to H.264. Ten-bit encoding does not restore missing source precision. Large downloads require browser memory. Test short sections first.
- EDL and offline Final Cut XML contain normal-speed video cuts only and require relinking. Timeline JSON stores project references. Test interchange with your target application. Select a new nested clip and choose Open nested timeline. Apply to parent renders a new version. Save the parent to keep the change. Older flat snapshots have no editable child.
- Set an ending speed to ramp continuously. Audio follows in short steps. Optical flow applies to slowed shots longer than half a second. Dissolves and wipes hold the last outgoing frame and are best previewed by playing across the cut. For animated polygon masks, select B-roll, trace the subject and move vertices at later frames. Positions interpolate between keys. Feathering appears on export. Turn on **Spline** to round the outline and adjust Curve. Use **Track forward** on a video overlay to follow the selected region. Review the keys and choose **Apply mask**, then save.
- Proxies are cached in apps/api/storage/editor-cache. KLIPFORGE_SCRATCH can redirect caption and LUT render scratch files. The original media and database stay local. To enable AAF in another checkout, run the following from the repository root.

```sh
python3 -m pip install --target apps/api/vendor -r apps/api/scripts/requirements-aaf.txt
```

## RAW sequences

Use LibRaw-compatible stills or numbered DNG frames. Keep the camera originals. Development produces a ProRes master and a browser preview. Install the RAW dependencies with the same Python used by the API. The polygon mask renderer also requires Pillow.

```sh
/usr/bin/python3 -m pip install --target apps/api/raw-vendor -r apps/api/scripts/requirements-raw.txt
```

## Tap to track

Select a B-roll video or video overlay, open **Edit clip** on mobile and choose **Tap to track**. Pause on a clear frame and tap the center of the person or object. The editor finds a boundary and follows it in both directions. Playback begins after analysis. Tap again to replace the selection, or use **Apply mask** and **Save**. Cancel preserves your previous edit. **Rotoscope → Edit path** lets you refine individual keys.

**Tap to track** refreshes the outline of recognized subjects as their pose changes. OpenCV follows motion between detections. The tracker can interpolate short gaps when the positions agree, and looks across the frame for a similar appearance after longer gaps. The mask disappears from preview and export when the match is lost. Use **Review return** to inspect each reacquisition and **Hide mask** or **Restore mask** in the path editor to correct it.

Colour, texture and movement provide visual cues. Similar clothing, drastic lighting changes, sustained blur and subjects partly outside the picture can cause a lost or incorrect match. Unrecognized objects use a MobileSAM mask and a reference patch, so changes in shape or viewpoint are harder to follow. Tracking stops at the first source loop boundary. Split looping footage at the wrap to track further.

For a fresh install, install the Python requirements above and run these commands from the repository root. The installer checks SHA-256 digests for the [Acly MobileSAM ONNX export](https://huggingface.co/Acly/MobileSAM) and [YOLOv8n-seg](https://huggingface.co/mobilint/YOLOv8n-seg). No footage is uploaded for detection.

```sh
/usr/bin/python3 apps/api/scripts/install_tracker.py
/usr/bin/python3 apps/api/scripts/test_tracking.py
```

## Manual tracking and interchange

OpenCV tracks translation, rotation and uniform scale using image detail inside the outline. Select a tight region with visible texture. Tracking stops at a confidence loss, the next existing key, the end of the source or 600 frames per pass. Correct the vertices and continue from the final key. **Undo track** restores the state before the latest pass. Occlusion, deformation, motion blur and moving backgrounds can cause drift. The closed cardinal spline passes through every vertex and uses one curve setting for the entire mask. The Python dependencies for tracking and exchange are included in requirements-raw.txt.

Under **Encoding & exchange**, choose **Editing package** and render. Extract the ZIP before importing. It contains full referenced media, including unused portions. Review before sharing. Allow disk space for both the ProRes master and the ZIP. The browser holds the download until you dismiss its link, start another render or leave the editor.

- For Final Cut Pro or Premiere, open Final Cut.fcpxml or Premiere.xml and relink Master.mov. These edits retain the rendered look and original V1 cut boundaries. Effects and audio mixing are baked in.
- For editable media tracks use Sources.otio and relink Media if needed. V1 and A1 keep separate cut timing. Overlay and audio lanes carry source offsets. Inspect speed effects, stills, masks and mixes against the master. Freeze and ramp picture use the master for those cuts, so hide duplicate overlays there. Ramp audio uses average speed. Timeline.json retains KlipForge settings and a file map.
- AAF remains available separately for the two stereo stems. Keep the original project for editable nested sequences.
