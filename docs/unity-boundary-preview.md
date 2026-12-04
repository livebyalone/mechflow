# Boundary parameter preview (T28, disposable Editor fixture)

This pilot shows what a [T27 `parameters.json`](unity-parameters.md) would change
in a synthetic `ScriptableObject`. It has **no Apply**, no model or asset writer
in the preview code, and no connection to Mechflow or any game project. This is
not a plug-in for production use. The logical tick is not a Unity frame,
`FixedUpdate`, or a second.

## Run in a disposable project

Use an existing licensed Unity **2022.3.62f2** Editor. The template only needs the
Editor-bundled IMGUI module, not a downloaded package. From the Mechflow source
checkout in Windows Git Bash, with `unity` set to that Unity.exe's verified path
and `params` set to the public `(4,4)` DTO produced by the T27 commands:

```bash
scratch=$(mktemp -d ../unity-boundary-preview.XXXXXX)
mkdir -p "$scratch/PreviewInputs"
cp -R Tools/UnityBoundaryPreview/. "$scratch/"
cp -- "$params" "$scratch/PreviewInputs/parameters.json"
project=$(cd "$scratch" && pwd -W)
"$unity" -batchmode -nographics -quit -projectPath "$project" \
  -executeMethod Mechflow.UnityBoundaryPreview.BoundaryPreviewSmoke.Run \
  -logFile "$project/t28-smoke.log"
grep -F 'MECHFLOW_T28 PASS' "$project/t28-smoke.log"
```

Do not point the command at an existing game or the source template. The initial
check creates `Assets/BoundaryTrainingPreviewFixture.asset` **only if vacant** in
the marked disposable project; this fixture setup is not an import or Apply.
The preview itself reads the file from `PreviewInputs/` (outside `Assets/`) and
does not modify the file, the fixture or its `.meta`. It does not interpret
metadata from the DTO as a file path or as authorization. A passing check sees
`(2,2) → (4,4)` twice, verifies an asymmetric input maps to the right units,
refuses 12 invalid inputs, and compares the asset's values, dirty flag, bytes,
`.meta` bytes and GUID. The stable fixture can be checked again in the same copy.
The batch method tests the same validation and comparison used by the window.
After it passes, use the same copy to dispatch the real menu entry and check the
window state through the same selection and refresh actions used by the controls:

```bash
"$unity" -batchmode -nographics -quit -projectPath "$project" \
  -executeMethod Mechflow.UnityBoundaryPreview.BoundaryPreviewSmoke.RunWindow \
  -logFile "$project/t28-window.log"
grep -F 'MECHFLOW_T28_WINDOW PASS' "$project/t28-window.log"
```

The window smoke checks two previews and that clearing the fixture clears the
snapshot. It does not send mouse events or verify the rendered UI.

## Inspect the preview window

1. Open **the disposable copy** in that Editor. Select **Tools → Mechflow → Boundary Parameter Preview**.
2. Pick `Assets/BoundaryTrainingPreviewFixture.asset` in **Fixture asset**. Click
   **Preview PreviewInputs/parameters.json**. The saved `(2,2)` values appear
   next to `(4,4)`, labelled in units per training round and training rounds
   per logical tick, respectively. The engine revision and model digest are
   shown for review, not independently authenticated.
3. Preview again after changing the input. A validation error clears the old
   diff. Clear the fixture selection to check that both the diff and any previous
   error disappear. Nothing is automatically applied, and there is no Apply control.

The menu and each preview read require the template's
`ProjectSettings/MechflowBoundaryPreview.txt` marker. If the marker is missing or
incorrect, the menu is disabled; refreshing an already open window also refuses.
Do not add this marker to an existing game project.

On this pilot the reader accepts only the whitelisted Boundary v1 document,
including the exact units and integer ranges. The file is limited to 4096
bytes. `JsonUtility` by itself would silently ignore extra fields, so the
Editor reader validates the wire representation, including duplicate members,
before taking a snapshot of the two asset values. The .NET 8 T27 reader remains
a separate reference; the Editor does not launch it. Future production mapping,
Undo/Apply and actual game-counter comparison are separate decisions.
