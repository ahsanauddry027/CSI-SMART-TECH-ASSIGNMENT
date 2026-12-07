import React from 'react';

/** A coloured lamp dot. `color` is a lamp state such as GREEN, YELLOW, RED or UNKNOWN. */
export function StatusDot({ color }) {
  return <i aria-hidden="true" className={'dot ' + color.toLowerCase()} />;
}
