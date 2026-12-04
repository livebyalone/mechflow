// 用途：在一次性工程验证 T28 参数差异、拒绝路径、资产只读性和窗口入口。
// 用法：Unity -batchmode -executeMethod Mechflow.UnityBoundaryPreview.BoundaryPreviewSmoke.Run（或 RunWindow / RunWindowWithoutFixture）
// 2026-12-04；Unity 2022.3 Editor，无额外测试包；参见 docs/unity-boundary-preview.md。
using System;
using System.IO;
using System.Linq;
using System.Text;
using UnityEditor;
using UnityEngine;

namespace Mechflow.UnityBoundaryPreview
{
    public static class BoundaryPreviewSmoke
    {
        private const string AssetPath = "Assets/BoundaryTrainingPreviewFixture.asset";

        public static void Run()
        {
            RequireDisposableBatch();
            var root = Path.GetDirectoryName(Application.dataPath);
            var file = Path.Combine(root, "PreviewInputs", "parameters.json");
            Require(File.Exists(file), "Missing PreviewInputs/parameters.json");
            var assetFile = Path.Combine(root, AssetPath);
            var metaFile = assetFile + ".meta";
            var asset = AssetDatabase.LoadAssetAtPath<BoundaryTrainingPreviewAsset>(AssetPath);
            if (asset == null)
            {
                // 仅布置一次新的合成基线，从不覆盖现存文件或 .meta。
                Require(!File.Exists(assetFile) && !File.Exists(metaFile), "Refusing to replace an existing asset");
                asset = ScriptableObject.CreateInstance<BoundaryTrainingPreviewAsset>();
                AssetDatabase.CreateAsset(asset, AssetPath);
                AssetDatabase.SaveAssetIfDirty(asset);
            }

            var before = File.ReadAllBytes(assetFile);
            var beforeMeta = File.ReadAllBytes(metaFile);
            var guid = AssetDatabase.AssetPathToGUID(AssetPath);
            Require(guid.Length == 32 && !EditorUtility.IsDirty(asset), "Expected a clean fixture with a GUID");
            var first = ReadFile(asset, file);
            var second = ReadFile(asset, file);
            Require(first.CurrentRecruitsPerRound == 2 && first.CurrentTrainingRoundsPerTick == 2,
                "Expected baseline (2,2)");
            Require(first.Candidate.RecruitsPerRound == 4 && first.Candidate.TrainingRoundsPerTick == 4,
                "Expected T27 candidate (4,4)");
            Require(second.CurrentRecruitsPerRound == first.CurrentRecruitsPerRound &&
                second.CurrentTrainingRoundsPerTick == first.CurrentTrainingRoundsPerTick &&
                second.Candidate.RecruitsPerRound == first.Candidate.RecruitsPerRound &&
                second.Candidate.TrainingRoundsPerTick == first.Candidate.TrainingRoundsPerTick &&
                second.Candidate.InputDigest == first.Candidate.InputDigest &&
                second.Candidate.EngineCommit == first.Candidate.EngineCommit,
                "Repeated previews must describe the same diff and source");

            // 故意使用两个不同的计量字段值，避免 (4,4) 掩盖字段接反。
            var valid = File.ReadAllText(file);
            var asymmetric = valid.Replace("\"recruitsPerRound\":4", "\"recruitsPerRound\":1")
                .Replace("\"trainingRoundsPerTick\":4", "\"trainingRoundsPerTick\":5");
            var separate = ReadText(asset, asymmetric);
            Require(separate.Candidate.RecruitsPerRound == 1 && separate.Candidate.TrainingRoundsPerTick == 5,
                "Counts must stay mapped to their own units");
            var escaped = ReadText(asset, " \r\n" + valid.Replace("\"recruitsPerRound\"", "\"\\u0072ecruitsPerRound\"") + "\r\n ");
            Require(escaped.Candidate.RecruitsPerRound == 4, "A legal JSON escape must not alter the member name");

            Reject(asset, "{\"future\":[{}],\"formatVersion\":2}", "UNSUPPORTED_VERSION");
            Reject(asset, valid.Replace("\"timeUnit\":\"tick\"", "\"timeUnit\":\"second\""), "INVALID_FIELD");
            Reject(asset, valid.Replace("\"recruitsPerRound\":4", "\"recruitsPerRound\":6"), "INVALID_FIELD");
            Reject(asset, valid.Replace("\"recruitsPerRound\":4", "\"recruitsPerRound\":\"4\""), "INVALID_FIELD");
            Reject(asset, valid.Replace("\"recruitsPerRound\":4", "\"recruitsPerRound\":4.0"), "INVALID_FIELD");
            Reject(asset, valid.Replace("\"recruitsPerRound\":4", "\"recruitsPerRound\":4,\"\\u0072ecruitsPerRound\":4"), "INVALID_FIELD");
            Reject(asset, valid.Replace("\"recruitsPerRound\":4", "\"recruitsPerRound\":4,\"capacity\":2"), "INVALID_FIELD");
            Reject(asset, valid.Replace(",\"trainingRoundsPerTick\":4", ""), "INVALID_FIELD");
            Reject(asset, valid.TrimEnd() + "{}", "INVALID_JSON");
            Reject(asset, valid.TrimEnd().Insert(valid.TrimEnd().Length - 1, ","), "INVALID_JSON");
            Reject(asset, new string(' ', 4097), "INPUT_LIMIT");
            RejectBytes(asset, new byte[] { 0xff }, "INVALID_UTF8");

            // 除了内存值和 dirty 标记，还要比较磁盘与资源身份。
            Require(asset.RecruitsPerRound == 2 && asset.TrainingRoundsPerTick == 2 && !EditorUtility.IsDirty(asset),
                "Preview changed in-memory asset state");
            Require(before.SequenceEqual(File.ReadAllBytes(assetFile)) && beforeMeta.SequenceEqual(File.ReadAllBytes(metaFile)) &&
                guid == AssetDatabase.AssetPathToGUID(AssetPath), "Preview changed asset bytes, meta or GUID");
            Debug.Log($"MECHFLOW_T28 PASS unity={Application.unityVersion} diff=(2,2)->(4,4) repeated=2 rejected=12 unchanged=true guid={guid}");
        }

        public static void RunWindow()
        {
            RequireDisposableBatch();
            var asset = AssetDatabase.LoadAssetAtPath<BoundaryTrainingPreviewAsset>(AssetPath);
            Require(asset != null && !EditorUtility.IsDirty(asset), "Run the data smoke first to prepare a clean fixture");
            Require(EditorApplication.ExecuteMenuItem(BoundaryParameterPreviewWindow.MenuPath), "Preview menu is unavailable");
            var window = Resources.FindObjectsOfTypeAll<BoundaryParameterPreviewWindow>().Single();
            try
            {
                // 不先拖拽资产：走窗口按钮的入口，不伪造鼠标事件，也不改写参数文件。
                Require(window.Fixture == null, "Expected a fresh window without a selected test asset");
                for (int i = 0; i < 2; i++)
                {
                    window.RefreshPreview();
                    Require(window.Fixture == asset, "Preview must select the bundled test asset without a drag");
                    var diff = window.Snapshot;
                    Require(window.Error == null && diff != null &&
                        diff.CurrentRecruitsPerRound == 2 && diff.CurrentTrainingRoundsPerTick == 2 &&
                        diff.Candidate.RecruitsPerRound == 4 && diff.Candidate.TrainingRoundsPerTick == 4,
                        "Window must show the same (2,2) -> (4,4) snapshot on each preview");
                }
                window.Fixture = null;
                Require(window.Snapshot == null && window.Error == null, "Clearing the fixture must clear the window state");
                Require(asset.RecruitsPerRound == 2 && asset.TrainingRoundsPerTick == 2 && !EditorUtility.IsDirty(asset),
                    "The window changed the fixture");
                Debug.Log($"MECHFLOW_T28_WINDOW PASS unity={Application.unityVersion} diff=(2,2)->(4,4) repeated=2 defaultFixture=true selectionCleared=true unchanged=true");
            }
            finally { window.Close(); }
        }

        public static void RunWindowWithoutFixture()
        {
            RequireDisposableBatch();
            var assetFile = Path.Combine(Path.GetDirectoryName(Application.dataPath), AssetPath);
            Require(!File.Exists(assetFile) && !File.Exists(assetFile + ".meta"), "Run before preparing the disposable fixture");
            Require(EditorApplication.ExecuteMenuItem(BoundaryParameterPreviewWindow.MenuPath), "Preview menu is unavailable");
            var window = Resources.FindObjectsOfTypeAll<BoundaryParameterPreviewWindow>().Single();
            try
            {
                window.RefreshPreview();
                Require(window.Fixture == null && window.Snapshot == null &&
                    window.Error?.Contains(AssetPath) == true, "Preview must explain where the missing test asset belongs");
                Require(!File.Exists(assetFile) && !File.Exists(assetFile + ".meta"), "Preview created a test asset or meta");
                Debug.Log("MECHFLOW_T28_MISSING_FIXTURE PASS explained=true created=false");
            }
            finally { window.Close(); }
        }

        private static void RequireDisposableBatch() =>
            Require(Application.isBatchMode && BoundaryParameterPreviewWindow.IsDisposableProject(),
                "Smoke requires the disposable T28 project in batch mode");

        private static BoundaryParameterPreview ReadFile(BoundaryTrainingPreviewAsset asset, string file)
        {
            using var input = File.OpenRead(file);
            return BoundaryParameterPreview.Read(asset, input);
        }

        private static BoundaryParameterPreview ReadText(BoundaryTrainingPreviewAsset asset, string text)
        {
            using var input = new MemoryStream(Encoding.UTF8.GetBytes(text));
            return BoundaryParameterPreview.Read(asset, input);
        }

        private static void Reject(BoundaryTrainingPreviewAsset asset, string text, string expected) =>
            RejectBytes(asset, Encoding.UTF8.GetBytes(text), expected);

        private static void RejectBytes(BoundaryTrainingPreviewAsset asset, byte[] bytes, string expected)
        {
            using var input = new MemoryStream(bytes);
            try { BoundaryParameterPreview.Read(asset, input); }
            catch (BoundaryParameterException error)
            {
                Require(error.Code == expected, $"Expected {expected}, received {error.Code}");
                return;
            }
            throw new InvalidOperationException($"Expected {expected}, but preview accepted the file");
        }

        private static void Require(bool condition, string message)
        {
            if (!condition) throw new InvalidOperationException(message);
        }
    }
}
