import assert from 'node:assert/strict'

export const DIALOG_SURFACE_SELECTOR = '[role="dialog"], [role="alertdialog"], .pi-dialog, .pi-popover'

export function evaluateSurfaceGeometry(
  surfaces,
  { viewport, maxWidth = 1280, tolerance = 1, requirePaperInkRoot = true, requireVisible = false, scrollWidth = null } = {},
) {
  const violations = []
  const widthLimit = typeof maxWidth === 'number' && maxWidth > 0 ? maxWidth : null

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
    if (
      surface.display === 'none'
      || surface.visibility !== 'visible'
      || !(Number(surface.opacity) > 0)
      || surface.ancestorHidden === true
    ) {
      violations.push({
        code: 'INVISIBLE_STYLE',
        label,
        display: surface.display,
        visibility: surface.visibility,
        opacity: surface.opacity,
        ancestorHidden: Boolean(surface.ancestorHidden),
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
    if (surface.ancestorClipped === true) {
      violations.push({ code: 'CLIPPED_BY_ANCESTOR', label, rect, clipBounds: surface.clipBounds ?? null })
    }
    if (widthLimit !== null && rect.width > widthLimit + tolerance) {
      violations.push({ code: 'EXCEEDS_MAX_WIDTH', label, width: rect.width, maxWidth: widthLimit })
    }
    if (surface.hitContained !== true) {
      violations.push({ code: 'OCCLUDED_BY_OTHER_ELEMENT', label, hitTag: surface.hitTag ?? null })
    }
  }

  if (typeof scrollWidth === 'number' && scrollWidth > viewport.width + tolerance) {
    violations.push({ code: 'HORIZONTAL_OVERFLOW', label: 'document', scrollWidth, viewportWidth: viewport.width })
  }

  return {
    ok: violations.length === 0,
    checkedCount: surfaces.length,
    viewport,
    maxWidth: widthLimit,
    violations,
  }
}

export async function collectDialogSurfaces(page, { selector = DIALOG_SURFACE_SELECTOR, includeHidden = false } = {}) {
  return page.evaluate(({ query, includeHidden }) => {
    const viewport = { width: window.innerWidth, height: window.innerHeight }
    const scrollWidth = document.documentElement.scrollWidth
    const elements = [...document.querySelectorAll(query)]
    const surfaces = []
    let hiddenCount = 0
    for (const element of elements) {
      const style = window.getComputedStyle(element)
      if (style.display === 'none') {
        hiddenCount += 1
        if (!includeHidden) continue
      }
      let ancestorHidden = false
      const rect = element.getBoundingClientRect()
      const clipBounds = { left: 0, top: 0, right: viewport.width, bottom: viewport.height }
      let hasClippingAncestor = false
      let fixedCrossed = style.position !== 'fixed'
      const clipsOverflow = value => value === 'hidden' || value === 'clip' || value === 'scroll' || value === 'auto'
      for (let cur = element.parentElement; cur; cur = cur.parentElement) {
        const curStyle = window.getComputedStyle(cur)
        if (
          curStyle.display === 'none'
          || curStyle.visibility === 'hidden'
          || curStyle.visibility === 'collapse'
          || !(Number.parseFloat(curStyle.opacity) > 0)
        ) {
          ancestorHidden = true
        }
        if (
          !fixedCrossed
          && (
            curStyle.transform !== 'none'
            || curStyle.perspective !== 'none'
            || curStyle.filter !== 'none'
            || curStyle.contain.includes('paint')
            || curStyle.contain.includes('layout')
          )
        ) {
          fixedCrossed = true
        }
        if (fixedCrossed && (clipsOverflow(curStyle.overflowX) || clipsOverflow(curStyle.overflowY))) {
          const curRect = cur.getBoundingClientRect()
          if (clipsOverflow(curStyle.overflowX)) {
            clipBounds.left = Math.max(clipBounds.left, curRect.left)
            clipBounds.right = Math.min(clipBounds.right, curRect.right)
            hasClippingAncestor = true
          }
          if (clipsOverflow(curStyle.overflowY)) {
            clipBounds.top = Math.max(clipBounds.top, curRect.top)
            clipBounds.bottom = Math.min(clipBounds.bottom, curRect.bottom)
            hasClippingAncestor = true
          }
        }
      }
      const ancestorClipped = hasClippingAncestor && rect.width > 0 && rect.height > 0 && (
        rect.left < clipBounds.left - 1
        || rect.top < clipBounds.top - 1
        || rect.right > clipBounds.right + 1
        || rect.bottom > clipBounds.bottom + 1
      )
      const label = (
        element.getAttribute('aria-label')
        || document.getElementById(element.getAttribute('aria-labelledby') ?? '')?.textContent
        || element.className
        || element.tagName
      ).toString().trim().slice(0, 64)
      const clampX = value => Math.min(Math.max(value, 0), Math.max(0, viewport.width - 1))
      const clampY = value => Math.min(Math.max(value, 0), Math.max(0, viewport.height - 1))
      let hitContained = false
      let hitTag = null
      if (rect.width > 0 && rect.height > 0 && !ancestorHidden && style.display !== 'none') {
        const cx = clampX(rect.left + rect.width / 2)
        const cy = clampY(rect.top + rect.height / 2)
        const hit = document.elementFromPoint(cx, cy)
        if (hit) hitTag = hit.tagName.toLowerCase()
        hitContained = Boolean(hit && (hit === element || element.contains(hit)))
      }
      surfaces.push({
        label,
        insidePaperInk: Boolean(element.closest('.paper-ink')),
        display: style.display,
        visibility: style.visibility,
        opacity: Number.parseFloat(style.opacity),
        ancestorHidden,
        ancestorClipped,
        clipBounds: hasClippingAncestor ? {
          left: Math.round(clipBounds.left * 100) / 100,
          top: Math.round(clipBounds.top * 100) / 100,
          right: Math.round(clipBounds.right * 100) / 100,
          bottom: Math.round(clipBounds.bottom * 100) / 100,
        } : null,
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
    return { viewport, scrollWidth, surfaces, hiddenCount }
  }, { query: selector, includeHidden })
}

export async function checkPaperInkDialogVisibility(page, options = {}) {
  const { selector = DIALOG_SURFACE_SELECTOR, checkHorizontalOverflow = false, includeHidden = false, ...rest } = options
  const collected = await collectDialogSurfaces(page, { selector, includeHidden })
  const evaluated = evaluateSurfaceGeometry(collected.surfaces, {
    viewport: collected.viewport,
    scrollWidth: checkHorizontalOverflow ? collected.scrollWidth : null,
    ...rest,
  })
  return { ...evaluated, hiddenCount: collected.hiddenCount }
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
