/** One turn of the event loop: lets the promises a test started settle (shared by the UI's tests). */
export const tick = (): Promise<unknown> => new Promise((r) => setTimeout(r, 0));
