import type { BlueprintRippleField } from '../../../shared/blueprint-ripple-patch'

export const RIPPLE_FIELD_LABELS: Record<BlueprintRippleField, readonly [string, string, string]> = {
  title: ['标题', 'Title', 'タイトル'],
  role: ['定位', 'Role', '章の役割'],
  purpose: ['主角小目标', 'Protagonist goal', '主人公の小目標'],
  keyEvents: ['冲突与转折', 'Conflict and turn', '対立と転機'],
  suspenseHook: ['悬念钩子', 'Suspense hook', '次への引き'],
  startState: ['本章起点', 'Chapter start', 'この章の始まり'],
  endState: ['本章终点', 'Chapter end', 'この章の終わり'],
  mustAvoid: ['本章不要写', 'Keep out', 'この章で書かないこと'],
  povCharacter: ['视角人物', 'Point of view', '視点人物'],
  characters: ['出场人物', 'Characters', '登場人物'],
}
