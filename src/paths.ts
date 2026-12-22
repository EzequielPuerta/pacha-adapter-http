/** Removes the slashes at the end of a path or URL. A loop, not a regular expression: `/\/+$/` is slow on a string with many `/` that does not end the way it expects. */
export function trimTrailingSlashes(value: string): string {
	let end = value.length;
	while (end > 0 && value[end - 1] === '/') end--;
	return value.slice(0, end);
}
