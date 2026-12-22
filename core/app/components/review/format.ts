export function message(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).replace(
    /^Error invoking remote method '[^']+': (?:Error: )?/,
    '',
  );
}

export function elapsed(seconds: number) {
  const age = Math.max(0, Date.now() / 1000 - seconds);
  return age < 60
    ? 'now'
    : age < 3600
      ? Math.floor(age / 60) + 'm'
      : age < 86_400
        ? Math.floor(age / 3600) + 'h'
        : Math.floor(age / 86_400) + 'd';
}
