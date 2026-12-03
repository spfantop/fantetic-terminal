// Docker accepts a container ID or a name beginning with an alphanumeric character.
export const isDockerContainerTarget = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9]/.test(value) && !/[^a-zA-Z0-9_.-]/.test(value);
