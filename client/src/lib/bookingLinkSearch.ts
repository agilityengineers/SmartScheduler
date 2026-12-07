/** Search on the Booking Links screen: by title, slug or description. */
interface Searchable {
  title?: string | null;
  slug?: string | null;
  description?: string | null;
}

export function matchesBookingLinkSearch(link: Searchable, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [link.title, link.slug, link.description].some(
    value => typeof value === 'string' && value.toLowerCase().includes(needle)
  );
}
