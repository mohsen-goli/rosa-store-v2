import { create } from "zustand";

/**
 * Global UI state shared across the storefront
 * (mobile navigation drawer, search box).
 */
interface UiState {
  mobileMenuOpen: boolean;
  searchQuery: string;
  setMobileMenuOpen: (open: boolean) => void;
  toggleMobileMenu: () => void;
  setSearchQuery: (query: string) => void;
}

export const useUiStore = create<UiState>((set) => ({
  mobileMenuOpen: false,
  searchQuery: "",

  setMobileMenuOpen: (open) => set({ mobileMenuOpen: open }),

  toggleMobileMenu: () =>
    set((state) => ({ mobileMenuOpen: !state.mobileMenuOpen })),

  setSearchQuery: (query) => set({ searchQuery: query }),
}));
