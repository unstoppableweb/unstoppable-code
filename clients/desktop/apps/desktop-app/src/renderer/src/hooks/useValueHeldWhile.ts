import { useState } from 'react';

export function useValueHeldWhile<T>(value: T, hold: boolean): T {
  const [held, setHeld] = useState(value);
  if (!hold && held !== value) {
    setHeld(value);
    return value;
  }
  return hold ? held : value;
}
