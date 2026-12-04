/**
 * The signed-in user's photos and albums, for the image pickers.
 *
 * WHY THIS EXISTS (2026-12-04)
 * ----------------------------
 * Five pickers fetched https://api.vegvisr.org/list-r2-images with no login. That endpoint listed
 * the first 1000 objects of the shared photo bucket to anyone on the internet (864 images), and
 * its `album` parameter was silently ignored. The album list came from
 * https://api.vegvisr.org/photo-albums, which no longer exists (404).
 *
 * Both now come from the workers that own the data, with the user's token:
 *   - photos-api.vegvisr.org/list-r2-images — the user's own photos (their albums + their uploads);
 *     the Superadmin sees the whole bucket; ?album=<name> really filters.
 *   - albums.vegvisr.org/photo-albums — the user's own album names.
 * Without a login both answer 401, and these helpers return an empty list.
 */
const PHOTOS_API = 'https://photos-api.vegvisr.org'
const ALBUMS_API = 'https://albums.vegvisr.org'
// The pickers have always shown still images only; photos-worker also lists video and pdf.
const PICKER_IMAGE = /\.(png|jpe?g|gif|webp)$/i

const tokenOf = (userStore) => userStore?.emailVerificationToken || null

export async function fetchPhotoLibrary(userStore, { album = '' } = {}) {
  const token = tokenOf(userStore)
  if (!token) {
    console.warn('[photoLibrary] not signed in — no photos to list')
    return []
  }
  const url = new URL(`${PHOTOS_API}/list-r2-images`)
  if (album) url.searchParams.set('album', album)
  const res = await fetch(url.toString(), { headers: { 'X-API-Token': token } })
  if (!res.ok) {
    console.error(`[photoLibrary] list-r2-images answered ${res.status}`)
    throw new Error(`HTTP error! status: ${res.status}`)
  }
  const data = await res.json()
  const images = Array.isArray(data?.images) ? data.images : []
  return images.filter((img) => img && PICKER_IMAGE.test(img.key || ''))
}

export async function fetchPhotoAlbumNames(userStore) {
  const token = tokenOf(userStore)
  if (!token) return []
  const res = await fetch(`${ALBUMS_API}/photo-albums`, { headers: { 'X-API-Token': token } })
  if (!res.ok) {
    console.error(`[photoLibrary] photo-albums answered ${res.status}`)
    throw new Error(`HTTP error! status: ${res.status}`)
  }
  const data = await res.json()
  return Array.isArray(data?.albums) ? data.albums.filter((a) => typeof a === 'string') : []
}
