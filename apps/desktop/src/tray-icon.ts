/**
 * The tray icon (docs/stopping.md, "The kill switch and the latch"): a 32x32 PNG, a solid red circle (about #c62828, edge softened) on a transparent
 * background, with a white "K" (a vertical bar and two arms). Drawn once by a small script (zlib and struct, no libraries) and pasted here as a data URL,
 * so the app needs no image file at run time. main builds it with `nativeImage.createFromDataURL(TRAY_ICON_DATA_URL)`.
 */
export const TRAY_ICON_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAABDUlEQVR42tWX2w3DIAxFM0BH8AAZJqt4BFZgrP4zApOkpIKIojg1tlEp0v1BiHt42Jjlua5LpyBpS8Ikl4W5D3rn6zE9jELS/kUhjwULgEeSZ5hS8nkOEcCxpVFhXhTzXF0AqDU+WtOHXAA0WPUVwCXE1babmBMAe3sc7YWLVuY3ALG+mDWAV07MGlNFxwcAaFfWYV4ENYDTAAjM9+x5AgQpgNC8ZMyFtf2UkcL8PAZ26LVmBubvkGQnHqopwxZZF5ACMEhabgoA/CEAii6hIcQmDkMjCFAlIiVEMEnFCghn9hgJIcD0Oe6E8EMKEiYEWZCYlGQMiG14UXoDgH9Rlk/xMZniazbF53T49/wFIB8YiDZRkzYAAAAASUVORK5CYII=';
