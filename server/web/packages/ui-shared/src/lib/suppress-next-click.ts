export function suppressNextClick(doc: Document): void {
  let armingPressEnded = false;
  const handler = (event: Event): void => {
    event.preventDefault();
    event.stopPropagation();
    remove();
  };
  const markPressEnd = (): void => {
    armingPressEnded = true;
  };
  const disarmOnNewPress = (): void => {
    if (armingPressEnded) {
      remove();
    }
  };
  const remove = (): void => {
    doc.removeEventListener('click', handler, true);
    doc.removeEventListener('mouseup', markPressEnd, true);
    doc.removeEventListener('mousedown', disarmOnNewPress, true);
    doc.removeEventListener('pointerdown', disarmOnNewPress, true);
  };
  doc.addEventListener('click', handler, true);
  doc.addEventListener('mouseup', markPressEnd, true);
  doc.addEventListener('mousedown', disarmOnNewPress, true);
  doc.addEventListener('pointerdown', disarmOnNewPress, true);
  doc.defaultView?.setTimeout(remove, 500);
}
