// 用途：给 T28 只读预览提供两项当前值。用法：由沙盒验收创建，不迁入正式项目。
// 2026-12-04；Unity 2022.3 Editor；参见 docs/unity-boundary-preview.md。
using UnityEngine;

namespace Mechflow.UnityBoundaryPreview
{
    public sealed class BoundaryTrainingPreviewAsset : ScriptableObject
    {
        // 私有序列化字段允许 Unity 保存夹具，预览只能读取，不能赋值。
        [SerializeField, HideInInspector] private int recruitsPerRound = 2;
        [SerializeField, HideInInspector] private int trainingRoundsPerTick = 2;

        public int RecruitsPerRound => recruitsPerRound;
        public int TrainingRoundsPerTick => trainingRoundsPerTick;
    }
}
