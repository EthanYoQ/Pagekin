import { draftUnitName, draftUnitsText } from '../shared/draft-units'
import { resolveWritingLanguage } from '../shared/writing-language'
import { activeInterfaceLocale, useLocaleStore } from '../stores/locale-store'
import { useProjectStore } from '../stores/project-store'

export function useDraftUnits() {
  const interfaceLocale = useLocaleStore(activeInterfaceLocale)
  const locale = useLocaleStore(s => s.locale)
  const language = useProjectStore(s => resolveWritingLanguage(s.currentProject?.novelConfig.writingLanguage))
  return {
    amount: (count: number, shown = count.toLocaleString(locale)) => draftUnitsText(count, language, interfaceLocale, shown),
    name: (count?: number) => draftUnitName(language, interfaceLocale, count),
  }
}
