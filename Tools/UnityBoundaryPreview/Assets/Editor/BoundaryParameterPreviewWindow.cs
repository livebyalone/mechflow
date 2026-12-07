// 用途：预览 T27 参数差异；仅在明确启用的临时夹具上允许一次可撤销、不自动保存的 Apply。
// 用法：Tools > Mechflow > Boundary Parameter Preview；2026-12-04；Unity 2022.3 Editor。
// 文件固定放在沙盒的 PreviewInputs/parameters.json，参见 docs/unity-boundary-preview.md。
using System;
using System.IO;
using UnityEditor;
using UnityEngine;

namespace Mechflow.UnityBoundaryPreview
{
    internal sealed class BoundaryParameterPreview
    {
        internal int CurrentRecruitsPerRound { get; }
        internal int CurrentTrainingRoundsPerTick { get; }
        internal int FixtureRevision { get; }
        internal BoundaryParameterDocument Candidate { get; }
        internal bool HasChanges => CurrentRecruitsPerRound != Candidate.RecruitsPerRound ||
            CurrentTrainingRoundsPerTick != Candidate.TrainingRoundsPerTick;

        private BoundaryParameterPreview(BoundaryTrainingPreviewAsset target, BoundaryParameterDocument candidate)
        {
            CurrentRecruitsPerRound = target.RecruitsPerRound;
            CurrentTrainingRoundsPerTick = target.TrainingRoundsPerTick;
            FixtureRevision = EditorUtility.GetDirtyCount(target);
            Candidate = candidate;
        }

        // 窗口和 Editor 批测均走此入口：验证数据，再取两项当前值，不修改资产。
        internal static BoundaryParameterPreview Read(BoundaryTrainingPreviewAsset target, Stream input) =>
            new BoundaryParameterPreview(target, BoundaryParameterDocument.Read(input));
    }

    internal sealed class BoundaryParameterPreviewWindow : EditorWindow
    {
        internal const string MenuPath = "Tools/Mechflow/Boundary Parameter Preview";
        private const string FixturePath = "Assets/BoundaryTrainingPreviewFixture.asset";
        private const string ApplyMarker = "MechflowBoundaryApply.txt";
        private static string ProjectRoot => Path.GetDirectoryName(Application.dataPath);
        private static string InputFile => Path.Combine(ProjectRoot, "PreviewInputs", "parameters.json");
        private BoundaryTrainingPreviewAsset fixture;
        private string status;

        internal BoundaryTrainingPreviewAsset Fixture
        {
            get => fixture;
            set
            {
                if (value == fixture) return;
                fixture = value;
                ClearReview();
            }
        }
        internal BoundaryParameterPreview Snapshot { get; private set; }
        internal string Error { get; private set; }

        [MenuItem(MenuPath, true)]
        internal static bool IsDisposableProject() =>
            HasProjectMarker("MechflowBoundaryPreview.txt", "mechflow-t28-disposable-boundary-preview");

        private static bool HasProjectMarker(string name, string expected)
        {
            var marker = Path.Combine(ProjectRoot, "ProjectSettings", name);
            try { return File.ReadAllText(marker).Trim() == expected; }
            catch (IOException) { return false; }
            catch (System.UnauthorizedAccessException) { return false; }
        }

        private bool CanApplyToFixture()
        {
            if (Fixture == null || EditorApplication.isPlayingOrWillChangePlaymode ||
                AssetDatabase.GetAssetPath(Fixture) != FixturePath || !AssetDatabase.IsMainAsset(Fixture) || !IsDisposableProject())
                return false;
            var guid = AssetDatabase.AssetPathToGUID(FixturePath);
            return guid.Length == 32 && HasProjectMarker(ApplyMarker, "mechflow-t29-disposable-boundary-apply:" + guid);
        }

        private void OnEnable() => Undo.undoRedoPerformed += OnUndoRedo;
        private void OnDisable() => Undo.undoRedoPerformed -= OnUndoRedo;

        private void OnUndoRedo()
        {
            ClearReview();
            Repaint();
        }

        private void ClearReview()
        {
            Snapshot = null;
            Error = null;
            status = null;
        }

        [MenuItem(MenuPath)]
        private static void Open()
        {
            if (IsDisposableProject()) GetWindow<BoundaryParameterPreviewWindow>("Boundary Preview");
        }

        private void OnGUI()
        {
            EditorGUILayout.HelpBox("Preview uses the bundled test asset if none is selected. A tick is a logical step, not a second or frame.", MessageType.Info);
            Fixture = (BoundaryTrainingPreviewAsset)EditorGUILayout.ObjectField("Test asset", Fixture,
                typeof(BoundaryTrainingPreviewAsset), false);
            if (GUILayout.Button("Preview test parameters")) RefreshPreview();

            var canApply = CanApplyToFixture();
            if (Fixture != null)
                EditorGUILayout.LabelField(canApply ? "Apply enabled for this test asset · no auto-save" : "Read-only preview", EditorStyles.wordWrappedLabel);
            if (Error != null) EditorGUILayout.HelpBox(Error, MessageType.Error);
            if (status != null) EditorGUILayout.HelpBox(status, MessageType.Info);
            var reviewed = Snapshot;
            if (Fixture == null || reviewed == null) return;

            EditorGUILayout.LabelField("Units · current → candidate", EditorStyles.boldLabel);
            EditorGUILayout.LabelField(DescribeRecruits(reviewed), EditorStyles.wordWrappedLabel);
            EditorGUILayout.LabelField(DescribeRounds(reviewed), EditorStyles.wordWrappedLabel);
            EditorGUILayout.LabelField("Source: boundary.yaml · semantics v1");
            EditorGUILayout.SelectableLabel(reviewed.Candidate.EngineCommit, EditorStyles.textField, GUILayout.Height(EditorGUIUtility.singleLineHeight));
            EditorGUILayout.SelectableLabel(reviewed.Candidate.InputDigest, EditorStyles.textField, GUILayout.Height(EditorGUIUtility.singleLineHeight));
            EditorGUILayout.HelpBox("Preview snapshot. Preview again after changing the file or asset.", MessageType.None);
            if (!canApply) return;

            using (new EditorGUI.DisabledScope(!reviewed.HasChanges))
            {
                if (GUILayout.Button("Apply to test asset…"))
                    TryApplyReviewedPreview(reviewed, message =>
                        EditorUtility.DisplayDialog("Apply reviewed parameters?", message, "Apply", "Cancel"));
            }
        }

        private static string DescribeRecruits(BoundaryParameterPreview reviewed) =>
            $"Recruits per training round: {reviewed.CurrentRecruitsPerRound} → {reviewed.Candidate.RecruitsPerRound}";

        private static string DescribeRounds(BoundaryParameterPreview reviewed) =>
            $"Training rounds per logical tick: {reviewed.CurrentTrainingRoundsPerTick} → {reviewed.Candidate.TrainingRoundsPerTick}";

        internal bool TryApplyReviewedPreview(BoundaryParameterPreview reviewed, Func<string, bool> confirm)
        {
            if (!CheckReview(reviewed)) return false;
            var message = $"{FixturePath}\n\n{DescribeRecruits(reviewed)}\n{DescribeRounds(reviewed)}" +
                "\n\nApply does not save. Use Edit > Undo to revert both values.";
            if (!confirm(message)) return false;

            // 确认期间预览、授权或资产可能已变，不能拿新状态替换用户确认的快照。
            if (!CheckReview(reviewed)) return false;
            try
            {
                using var input = File.OpenRead(InputFile);
                if (BoundaryParameterDocument.Read(input).DocumentDigest != reviewed.Candidate.DocumentDigest)
                    return RefuseApply("The parameter file changed after preview. Preview again.");
            }
            catch (BoundaryParameterException issue) { return RefuseApply($"{issue.Code}: {issue.Message} Preview again."); }
            catch (IOException) { return RefuseApply("Could not re-read PreviewInputs/parameters.json. Preview again."); }
            catch (System.UnauthorizedAccessException) { return RefuseApply("Cannot re-read the preview input. Preview again."); }

            using var serialized = new SerializedObject(Fixture);
            var recruits = serialized.FindProperty("recruitsPerRound");
            var rounds = serialized.FindProperty("trainingRoundsPerTick");
            if (recruits == null || rounds == null || recruits.propertyType != SerializedPropertyType.Integer ||
                rounds.propertyType != SerializedPropertyType.Integer)
                return RefuseApply("The fixture fields do not match this pilot.");

            recruits.intValue = reviewed.Candidate.RecruitsPerRound;
            rounds.intValue = reviewed.Candidate.TrainingRoundsPerTick;
            // 单次序列化提交自带 Unity Undo；隔离前后的 Undo 组，不保存资产。
            Undo.IncrementCurrentGroup();
            try
            {
                if (!serialized.ApplyModifiedProperties()) return RefuseApply("No fixture change was applied.");
                Undo.SetCurrentGroupName("Apply Boundary fixture parameters");
            }
            finally { Undo.IncrementCurrentGroup(); }

            ClearReview();
            status = "Applied to the fixture (unsaved). Use Edit > Undo to revert both values.";
            return true;
        }

        private bool CheckReview(BoundaryParameterPreview reviewed)
        {
            if (!CanApplyToFixture()) return RefuseApply("Apply is not enabled for this fixture.");
            if (reviewed == null || reviewed != Snapshot) return RefuseApply("Review a fresh preview before applying.");
            if (Fixture.RecruitsPerRound != reviewed.CurrentRecruitsPerRound ||
                Fixture.TrainingRoundsPerTick != reviewed.CurrentTrainingRoundsPerTick ||
                EditorUtility.GetDirtyCount(Fixture) != reviewed.FixtureRevision)
                return RefuseApply("The fixture changed after preview. Preview again.");
            if (!reviewed.HasChanges) return RefuseApply("The preview contains no changes.");
            return true;
        }

        private bool RefuseApply(string reason)
        {
            ClearReview();
            Error = reason;
            return false;
        }

        internal void RefreshPreview()
        {
            // 清掉旧结果：如果环境或新文件拒绝，不保留看似属于新输入的差异。
            ClearReview();
            if (!IsDisposableProject())
            {
                Error = "Preview is only available in the marked disposable project.";
                return;
            }
            if (Fixture == null)
            {
                Fixture = AssetDatabase.LoadAssetAtPath<BoundaryTrainingPreviewAsset>(FixturePath);
                if (Fixture == null)
                {
                    Error = $"Test asset not found: {FixturePath}. Open the prepared preview project, or run the data smoke to create it in this disposable copy.";
                    return;
                }
            }

            try
            {
                using var input = File.OpenRead(InputFile);
                Snapshot = BoundaryParameterPreview.Read(Fixture, input);
            }
            catch (BoundaryParameterException issue) { Error = $"{issue.Code}: {issue.Message}"; }
            catch (IOException) { Error = "Could not read PreviewInputs/parameters.json."; }
            catch (System.UnauthorizedAccessException) { Error = "Cannot read the preview input."; }
        }
    }
}
