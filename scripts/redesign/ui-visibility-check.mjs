import assert from 'node:assert/strict'

export const DIALOG_SURFACE_SELECTOR = '[role="dialog"], [role="alertdialog"], .pi-dialog, .pi-popover'

export function evaluateSurfaceGeometry(
  surfaces,
  { viewport, maxWidth = 1280, tolerance = 1, requirePaperInkRoot = true, requireVisible = false, scrollWidth = null } = {},
) {
  const violations = []
  const effectiveMaxWidth = typeof maxWidth === 'number' && maxWidth > 0 ? Math.min(viewport.width, maxWidth) : viewport.width

  if (requireVisible && surfaces.length === 0) {
    violations.push({ code: 'NO_VISIBLE_SURFACE', label: 'document' })
  }

  for (const surface of surfaces) {
    const label = surface.label || surface.selector || 'dialog'
    const rect = surface.rect ?? { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }
    if (requirePaperInkRoot && surface.insidePaperInk !== true) {
      violations.push({ code: 'OUTSIDE_PAPER_INK_ROOT', label })
    }
    if (!(rect.width > 0 && rect.height > 0)) {
      violations.push({ code: 'ZERO_BOUNDING_BOX', label, rect })
    }
    if (surface.display === 'none' || surface.visibility !== 'visible' || !(Number(surface.opacity) > 0)) {
      violations.push({
        code: 'INVISIBLE_STYLE',
        label,
        display: surface.display,
        visibility: surface.visibility,
        opacity: surface.opacity,
      })
    }
    if (
      rect.left < -tolerance
      || rect.top < -tolerance
      || rect.right > viewport.width + tolerance
      || rect.bottom > viewport.height + tolerance
    ) {
      violations.push({ code: 'CLIPPED_OUTSIDE_VIEWPORT', label, rect, viewport })
    }
    if (typeof maxWidth === 'number' && maxWidth > 0 && rect.right > effectiveMaxWidth + tolerance) {
      violations.push({ code: 'EXCEEDS_MAX_WIDTH', label, right: rect.right, maxWidth: effectiveMaxWidth })
    }
    if (surface.hitContained !== true) {
      violations.push({ code: 'OCCLUDED_BY_OTHER_ELEMENT', label, hitTag: surface.hitTag ?? null })
    }
  }

  if (typeof scrollWidth === 'number' && scrollWidth > effectiveMaxWidth + tolerance) {
    violations.push({ code: 'HORIZONTAL_OVERFLOW', label: 'document', scrollWidth, maxWidth: effectiveMaxWidth })
  }

  return {
    ok: violations.length === 0,
    checkedCount: surfaces.length,
    viewport,
    maxWidth: effectiveMaxWidth,
    violations,
  }
}

export async function collectDialogSurfaces(page, { selector = DIALOG_SURFACE_SELECTOR } = {}) {
  return page.evaluate(query => {
    const viewport = { width: window.innerWidth, height: window.innerHeight }
    const scrollWidth = document.documentElement.scrollWidth
    const elements = [...document.querySelectorAll(query)]
    const surfaces = []
    for (const element of elements) {
      const style = window.getComputedStyle(element)
      if (style.display === 'none') continue
      const rect = element.getBoundingClientRect()
      const label = (
        element.getAttribute('aria-label')
        || document.getElementById(element.getAttribute('aria-labelledby') ?? '')?.textContent
        || element.className
        || element.tagName
      ).toString().trim().slice(0, 64)
      const clampX = value => Math.min(Math.max(value, 0), Math.max(0, viewport.width - 1))
      const clampY = value => Math.min(Math.max(value, 0), Math.max(0, viewport.height - 1))
      const points = [
        [clampX(rect.left + rect.width / 2), clampY(rect.top + rect.height / 2)],
        [clampX(rect.left + rect.width / 2), clampY(rect.top + Math.min(24, rect.height / 4))],
        [clampX(rect.left + Math.min(24, rect.width / 4)), clampY(rect.top + Math.min(24, rect.height / 4))],
      ]
      let hitContained = false
      let hitTag = null
      if (rect.width > 0 && rect.height > 0) {
        for (const [x, y] of points) {
          const hit = document.elementFromPoint(x, y)
          if (hit) hitTag = hit.tagName.toLowerCase()
          if (hit && (hit === element || element.contains(hit))) {
            hitContained = true
            break
          }
        }
      }
      surfaces.push({
        label,
        insidePaperInk: Boolean(element.closest('.paper-ink')),
        display: style.display,
        visibility: style.visibility,
        opacity: Number.parseFloat(style.opacity),
        rect: {
          left: Math.round(rect.left * 100) / 100,
          top: Math.round(rect.top * 100) / 100,
          right: Math.round(rect.right * 100) / 100,
          bottom: Math.round(rect.bottom * 100) / 100,
          width: Math.round(rect.width * 100) / 100,
          height: Math.round(rect.height * 100) / 100,
        },
        hitContained,
        hitTag,
      })
    }
    return { viewport, scrollWidth, surfaces }
  }, selector)
}

export async function checkPaperInkDialogVisibility(page, options = {}) {
  const { selector = DIALOG_SURFACE_SELECTOR, checkHorizontalOverflow = false, ...rest } = options
  const collected = await collectDialogSurfaces(page, { selector })
  return evaluateSurfaceGeometry(collected.surfaces, {
    viewport: collected.viewport,
    scrollWidth: checkHorizontalOverflow ? collected.scrollWidth : null,
    ...rest,
  })
}

export async function assertPaperInkDialogVisibility(page, options = {}) {
  const report = await checkPaperInkDialogVisibility(page, options)
  assert.equal(
    report.ok,
    true,
    `.paper-ink 对话框结构可见性校验失败：${JSON.stringify(report.violations)}`,
  )
  return report
}
