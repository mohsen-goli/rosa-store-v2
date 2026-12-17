import { supabase } from '../lib/supabase'

const bannerFiles = [
  'rosa-banner-01.webp',
  'rosa-banner-02.webp',
  'rosa-banner-03.webp',
  'rosa-banner-04.webp',
]

const optimizedBannerFolder = 'optimized-20261217-v1'

export default function Ban() {
  const client = supabase
  if (!client) return null

  const banners = bannerFiles.map((file, index) => ({
    file,
    src: client.storage
      .from('ban')
      .getPublicUrl(`${optimizedBannerFolder}/${file}`).data.publicUrl,
    alt: `ROSA Beauty promotional banner ${index + 1}`,
  }))

  return (
    <section
      aria-label="ROSA Beauty banners"
      className="mx-auto mt-8 w-full max-w-7xl px-4 sm:mt-10"
    >
      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        {banners.map((banner) => (
          <div
            key={banner.file}
            className="flex h-24 items-center justify-center overflow-hidden rounded-xl sm:h-28 lg:h-32"
          >
            <img
              src={banner.src}
              alt={banner.alt}
              loading="lazy"
              decoding="async"
              className="block h-full w-full object-contain transition-transform duration-300 hover:scale-[1.02]"
            />
          </div>
        ))}
      </div>
    </section>
  )
}
