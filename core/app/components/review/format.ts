export function message(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).replace(
    /^Error invoking remote method '[^']+': (?:Error: )?/,
    '',
  );
}

export function elapsed(seconds: number, includeMinutes = false) {
  const age = Math.max(0, Date.now() / 1000 - seconds);
  if (includeMinutes && age >= 3600 && age < 86_400) {
    const minutes = Math.floor(age / 60) % 60;
    return Math.floor(age / 3600) + 'h' + (minutes ? ' ' + minutes + 'm' : '');
  }
  return age < 60
    ? 'now'
    : age < 3600
      ? Math.floor(age / 60) + 'm'
      : age < 86_400
        ? Math.floor(age / 3600) + 'h'
        : Math.floor(age / 86_400) + 'd';
}
