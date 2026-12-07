// 用途：在已授权的临时 Unity 工程验证 T29 的取消确认、两字段 Apply、Undo 与 Redo。
// 用法：Unity -batchmode -executeMethod Mechflow.UnityBoundaryPreview.BoundaryApplySmoke.Run
// 2026-12-04；Unity 2022.3 Editor；仅用于 docs/unity-boundary-preview.md 的隔离复验。
using System;
using System.IO;
using System.Linq;
using System.Text;
using UnityEditor;
using UnityEngine;

namespace Mechflow.UnityBoundaryPreview
{
    public static class BoundaryApplySmoke
    {
        private const string AssetPath = "Assets/BoundaryTrainingPreviewFixture.asset";

        public static void Run()
        {
            Require(Application.isBatchMode && BoundaryParameterPreviewWindow.IsDisposableProject(),
                "Apply smoke requires a disposable project in batch mode");
            var root = Path.GetDirectoryName(Application.dataPath);
            var assetFile = Path.Combine(root, AssetPath);
            var input = Path.Combine(root, "PreviewInputs", "parameters.json");
            var guid = AssetDatabase.AssetPathToGUID(AssetPath);
            var marker = Path.Combine(root, "ProjectSettings", "MechflowBoundaryApply.txt");
            Require(guid.Length == 32 && File.Exists(marker) &&
                File.ReadAllText(marker).Trim() == "mechflow-t29-disposable-boundary-apply:" + guid,
                "Explicit opt-in for this fixture GUID is required");
            var asset = AssetDatabase.LoadAssetAtPath<BoundaryTrainingPreviewAsset>(AssetPath);
            Require(asset != null && !EditorUtility.IsDirty(asset), "Expected a clean fixture");
            ExpectValues(asset, 2, 2);
            var before = File.ReadAllBytes(assetFile);
            var beforeMeta = File.ReadAllBytes(assetFile + ".meta");
            var beforeInput = File.ReadAllBytes(input);
            var beforeMarker = File.ReadAllBytes(marker);

            Require(EditorApplication.ExecuteMenuItem(BoundaryParameterPreviewWindow.MenuPath), "Preview menu is unavailable");
            var window = Resources.FindObjectsOfTypeAll<BoundaryParameterPreviewWindow>().Single();
            var other = ScriptableObject.CreateInstance<BoundaryTrainingPreviewAsset>();
            try
            {
                // Cancel starts from the same one-click preview as a new window.
                Require(window.Fixture == null, "Expected a fresh window without a selected test asset");
                ExpectCancel(window, asset, other);
                ExpectPreview(window);
                WithTemporaryFile(marker, null, () =>
                    ExpectRefusal(window, window.Snapshot, "Apply is not enabled", UnexpectedConfirmation));
                ExpectPreview(window);
                WithTemporaryFile(marker, Encoding.UTF8.GetBytes("mechflow-t29-disposable-boundary-apply:" + new string('0', 32)), () =>
                    ExpectRefusal(window, window.Snapshot, "Apply is not enabled"));

                window.Fixture = other;
                ExpectPreview(window);
                ExpectRefusal(window, window.Snapshot, "Apply is not enabled");
                ExpectValues(other, 2, 2);
                window.Fixture = asset;
                ExpectRefusal(window, null, "Review a fresh preview");
                ExpectPreview(window);
                var replaced = window.Snapshot;
                ExpectPreview(window);
                ExpectRefusal(window, replaced, "Review a fresh preview");
                ExpectPreview(window);
                ExpectRefusal(window, window.Snapshot, "Review a fresh preview", _ =>
                {
                    ExpectPreview(window);
                    return true;
                });

                ExpectPreview(window);
                // 模拟确认期间仅改文件空白：DTO 值仍相同，但旧快照必须拒绝。
                WithTemporaryFile(input, beforeInput, () =>
                    ExpectRefusal(window, window.Snapshot, "The parameter file changed", _ =>
                    {
                        File.AppendAllText(input, "\n");
                        return true;
                    }));
                ExpectPreview(window);
                WithTemporaryFile(input, Encoding.UTF8.GetBytes("{\"formatVersion\":2}"), () =>
                    ExpectRefusal(window, window.Snapshot, "UNSUPPORTED_VERSION:"));
                ExpectValues(asset, 2, 2);
                Require(!EditorUtility.IsDirty(asset), "A refused Apply dirtied the fixture");

                // 确认期间发生的另一次编辑，不应被旧快照覆盖。
                ExpectPreview(window);
                ExpectRefusal(window, window.Snapshot, "The fixture changed", _ =>
                {
                    Undo.IncrementCurrentGroup();
                    using var changed = new SerializedObject(asset);
                    changed.FindProperty("recruitsPerRound").intValue = 3;
                    Require(changed.ApplyModifiedProperties(), "Could not stage a newer fixture value in memory");
                    return true;
                });
                ExpectValues(asset, 3, 2);
                Undo.PerformUndo();
                ExpectValues(asset, 2, 2);

                ExpectPreview(window);
                Require(window.TryApplyReviewedPreview(window.Snapshot, _ => true), $"The reviewed fixture change must apply: {window.Error}");
                ExpectValues(asset, 1, 5);
                Require(EditorUtility.IsDirty(asset) && window.Snapshot == null, "Apply must leave an unsaved change and invalidate the preview");
                Require(before.SequenceEqual(File.ReadAllBytes(assetFile)), "Apply wrote the asset to disk");
                ExpectPreview(window);
                Require(!window.Snapshot.HasChanges, "Same values should not offer Apply");
                ExpectRefusal(window, window.Snapshot, "The preview contains no changes", UnexpectedConfirmation);
                ExpectPreview(window);

                Undo.PerformUndo();
                ExpectValues(asset, 2, 2);
                Require(window.Snapshot == null, "Undo must invalidate the open preview");
                Undo.PerformRedo();
                ExpectValues(asset, 1, 5);
                Undo.PerformUndo();
                ExpectValues(asset, 2, 2);

                Require(before.SequenceEqual(File.ReadAllBytes(assetFile)) && beforeMeta.SequenceEqual(File.ReadAllBytes(assetFile + ".meta")) &&
                    beforeInput.SequenceEqual(File.ReadAllBytes(input)) && beforeMarker.SequenceEqual(File.ReadAllBytes(marker)) &&
                    guid == AssetDatabase.AssetPathToGUID(AssetPath), "Apply/Undo changed the disk asset, meta, input, marker or GUID");
                Debug.Log($"MECHFLOW_T29 PASS unity={Application.unityVersion} applied=(1,5) undone=(2,2) redone=(1,5) rejected=10 cancelPreservedPreview=true cancelNoUndo=true unchangedOnDisk=true guid={guid}");
            }
            finally
            {
                window.Close();
                UnityEngine.Object.DestroyImmediate(other);
            }
        }

        private static void ExpectCancel(BoundaryParameterPreviewWindow window, BoundaryTrainingPreviewAsset asset,
            BoundaryTrainingPreviewAsset other)
        {
            // 用已有的无关 Undo 动作做对照；一次 Undo 应直接撤掉它，而不是撤掉取消动作。
            Undo.IncrementCurrentGroup();
            using (var edit = new SerializedObject(other))
            {
                edit.FindProperty("recruitsPerRound").intValue = 3;
                Require(edit.ApplyModifiedProperties(), "Could not stage the unrelated Undo control");
            }
            Undo.IncrementCurrentGroup();
            ExpectValues(other, 3, 2);

            ExpectPreview(window);
            Require(window.Fixture == asset, "One-click preview must target the authorized test asset");
            var reviewed = window.Snapshot;
            int revision = EditorUtility.GetDirtyCount(asset);
            bool prompted = false;
            Require(!window.TryApplyReviewedPreview(reviewed, message =>
            {
                prompted = true;
                Require(message.Contains(AssetPath) && message.Contains("Recruits per training round: 2 → 1") &&
                    message.Contains("Training rounds per logical tick: 2 → 5"), "Confirm must show the reviewed path and both changes");
                return false;
            }), "Cancel must not apply the fixture");
            Require(prompted && window.Snapshot == reviewed && window.Error == null, "Cancel must keep the reviewed preview with no error");
            ExpectValues(asset, 2, 2);
            Require(!EditorUtility.IsDirty(asset) && EditorUtility.GetDirtyCount(asset) == revision, "Cancel dirtied the fixture");

            Undo.PerformUndo();
            ExpectValues(other, 2, 2);
            ExpectValues(asset, 2, 2);
        }

        private static bool UnexpectedConfirmation(string _) => throw new InvalidOperationException("Invalid request opened a confirmation");

        private static void ExpectPreview(BoundaryParameterPreviewWindow window)
        {
            window.RefreshPreview();
            Require(window.Error == null && window.Snapshot?.Candidate.RecruitsPerRound == 1 &&
                window.Snapshot?.Candidate.TrainingRoundsPerTick == 5, "Expected an asymmetric (1,5) DTO");
        }

        private static void ExpectRefusal(BoundaryParameterPreviewWindow window, BoundaryParameterPreview reviewed, string reason,
            Func<string, bool> confirm = null)
        {
            Require(!window.TryApplyReviewedPreview(reviewed, confirm ?? (_ => true)) && window.Snapshot == null &&
                window.Error?.StartsWith(reason, StringComparison.Ordinal) == true, $"Expected refusal and no preview: {reason}");
        }

        private static void WithTemporaryFile(string path, byte[] contents, Action check)
        {
            var backup = path + ".t29-smoke-backup";
            // File.Move 不覆盖遗留备份，只在测试副本短暂替换输入或标记。
            File.Move(path, backup);
            var created = false;
            try
            {
                if (contents != null)
                {
                    using var file = new FileStream(path, FileMode.CreateNew);
                    created = true;
                    file.Write(contents, 0, contents.Length);
                }
                check();
            }
            finally
            {
                if (created) File.Delete(path);
                File.Move(backup, path);
            }
        }

        private static void ExpectValues(BoundaryTrainingPreviewAsset asset, int recruits, int rounds) =>
            Require(asset.RecruitsPerRound == recruits && asset.TrainingRoundsPerTick == rounds,
                $"Expected ({recruits},{rounds}), got ({asset.RecruitsPerRound},{asset.TrainingRoundsPerTick})");

        private static void Require(bool condition, string message)
        {
            if (!condition) throw new InvalidOperationException(message);
        }
    }
}
