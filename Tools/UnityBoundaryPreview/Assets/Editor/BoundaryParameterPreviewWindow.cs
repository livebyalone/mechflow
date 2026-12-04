// 用途：显示临时资产和 T27 参数文件的只读差异。不提供 Apply 或保存动作。
// 用法：Tools > Mechflow > Boundary Parameter Preview；2026-12-04；Unity 2022.3 Editor。
// 文件固定放在沙盒的 PreviewInputs/parameters.json，参见 docs/unity-boundary-preview.md。
using System.IO;
using UnityEditor;
using UnityEngine;

namespace Mechflow.UnityBoundaryPreview
{
    internal sealed class BoundaryParameterPreview
    {
        internal int CurrentRecruitsPerRound { get; }
        internal int CurrentTrainingRoundsPerTick { get; }
        internal BoundaryParameterDocument Candidate { get; }

        private BoundaryParameterPreview(BoundaryTrainingPreviewAsset target, BoundaryParameterDocument candidate)
        {
            CurrentRecruitsPerRound = target.RecruitsPerRound;
            CurrentTrainingRoundsPerTick = target.TrainingRoundsPerTick;
            Candidate = candidate;
        }

        // 窗口和 Editor 批测均走此入口：验证数据，再取两项当前值，不修改资产。
        internal static BoundaryParameterPreview Read(BoundaryTrainingPreviewAsset target, Stream input) =>
            new BoundaryParameterPreview(target, BoundaryParameterDocument.Read(input));
    }

    internal sealed class BoundaryParameterPreviewWindow : EditorWindow
    {
        internal const string MenuPath = "Tools/Mechflow/Boundary Parameter Preview";
        private static string ProjectRoot => Path.GetDirectoryName(Application.dataPath);
        private BoundaryTrainingPreviewAsset fixture;

        internal BoundaryTrainingPreviewAsset Fixture
        {
            get => fixture;
            set
            {
                if (value == fixture) return;
                fixture = value;
                Snapshot = null;
                Error = null;
            }
        }
        internal BoundaryParameterPreview Snapshot { get; private set; }
        internal string Error { get; private set; }

        [MenuItem(MenuPath, true)]
        internal static bool IsDisposableProject()
        {
            var marker = Path.Combine(ProjectRoot, "ProjectSettings", "MechflowBoundaryPreview.txt");
            try { return File.ReadAllText(marker).Trim() == "mechflow-t28-disposable-boundary-preview"; }
            catch (IOException) { return false; }
            catch (System.UnauthorizedAccessException) { return false; }
        }

        [MenuItem(MenuPath)]
        private static void Open()
        {
            if (IsDisposableProject()) GetWindow<BoundaryParameterPreviewWindow>("Boundary Preview");
        }

        private void OnGUI()
        {
            EditorGUILayout.HelpBox("Read-only pilot. No Apply. One tick is a logical step, not a second or frame.", MessageType.Info);
            Fixture = (BoundaryTrainingPreviewAsset)EditorGUILayout.ObjectField("Fixture asset", Fixture,
                typeof(BoundaryTrainingPreviewAsset), false);

            using (new EditorGUI.DisabledScope(Fixture == null))
            {
                if (GUILayout.Button("Preview PreviewInputs/parameters.json")) RefreshPreview();
            }
            if (Error != null) EditorGUILayout.HelpBox(Error, MessageType.Error);
            if (Fixture == null || Snapshot == null) return;

            EditorGUILayout.LabelField("Units · current → candidate", EditorStyles.boldLabel);
            EditorGUILayout.LabelField($"Recruits per training round: {Snapshot.CurrentRecruitsPerRound} → {Snapshot.Candidate.RecruitsPerRound}");
            EditorGUILayout.LabelField($"Training rounds per logical tick: {Snapshot.CurrentTrainingRoundsPerTick} → {Snapshot.Candidate.TrainingRoundsPerTick}");
            EditorGUILayout.LabelField("Source: boundary.yaml · semantics v1");
            EditorGUILayout.SelectableLabel(Snapshot.Candidate.EngineCommit, EditorStyles.textField, GUILayout.Height(EditorGUIUtility.singleLineHeight));
            EditorGUILayout.SelectableLabel(Snapshot.Candidate.InputDigest, EditorStyles.textField, GUILayout.Height(EditorGUIUtility.singleLineHeight));
            EditorGUILayout.HelpBox("Preview snapshot. Preview again after changing the file or asset.", MessageType.None);
        }

        internal void RefreshPreview()
        {
            // 清掉旧结果：如果环境或新文件拒绝，不保留看似属于新输入的差异。
            Snapshot = null;
            Error = null;
            if (!IsDisposableProject())
            {
                Error = "Preview is only available in the marked disposable project.";
                return;
            }
            if (Fixture == null) return;

            var file = Path.Combine(ProjectRoot, "PreviewInputs", "parameters.json");
            try
            {
                using var input = File.OpenRead(file);
                Snapshot = BoundaryParameterPreview.Read(Fixture, input);
            }
            catch (BoundaryParameterException issue) { Error = $"{issue.Code}: {issue.Message}"; }
            catch (IOException) { Error = "Could not read PreviewInputs/parameters.json."; }
            catch (System.UnauthorizedAccessException) { Error = "Cannot read the preview input."; }
        }
    }
}
