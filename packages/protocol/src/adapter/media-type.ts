export function mediaTypeOf(contentType: string | null | undefined): string {
  return (contentType ?? '').split(';')[0].trim().toLowerCase();
}

export function isJsonMediaType(type: string): boolean {
  return type === 'application/json' || type.endsWith('+json');
}

export function isJsonContentType(contentType: string | null): boolean {
  return isJsonMediaType(mediaTypeOf(contentType));
}
