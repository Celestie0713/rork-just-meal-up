import React, { useState, useCallback, useEffect } from 'react';
import { Text, StyleSheet, FlatList, SafeAreaView, View, TextInput, TouchableOpacity, ScrollView, Linking, Platform, ActivityIndicator } from 'react-native';
import { Search, Filter, Heart, X, ChevronDown, MapPin, UtensilsCrossed, Map, Send, Plus, Trash2, Menu, Wallet, Sparkles } from 'lucide-react-native';
import { router, useLocalSearchParams } from 'expo-router';
import * as Haptics from 'expo-haptics';
import { UserCard } from '@/components/UserCard';
import { mockUsers } from '@/mocks/users';
import { useAuth } from '@/hooks/use-auth';
import { useUserLocation } from '@/hooks/use-user-location';
import { distanceMiles } from '@/utils/distance';
import { useNotifications } from '@/hooks/use-notifications';
import { useChat } from '@/hooks/use-chat';
import { useFavorites } from '@/hooks/use-favorites';
import { usePlacesSearch, haversineKm, formatDistanceKm } from '@/hooks/use-places-search';
import type { PlaceResult } from '@/hooks/use-places-search';

import { Colors } from '@/constants/colors';
import { BalanceModal } from '@/components/BalanceModal';
import { MealPickerModal } from '@/components/MealPickerModal';
import type { PickerPlace } from '@/components/MealPickerModal';
import { SuccessPopup } from '@/components/SuccessPopup';
import type { User } from '@/types/user';
import { getUserFavorites } from '@/mocks/user-favorites';

const COUNTRIES = [
    { name: 'Afghanistan', code: 'AF' }, { name: 'Albania', code: 'AL' }, { name: 'Algeria', code: 'DZ' },
    { name: 'Andorra', code: 'AD' }, { name: 'Angola', code: 'AO' }, { name: 'Argentina', code: 'AR' },
    { name: 'Armenia', code: 'AM' }, { name: 'Australia', code: 'AU' }, { name: 'Austria', code: 'AT' },
    { name: 'Azerbaijan', code: 'AZ' }, { name: 'Bahrain', code: 'BH' }, { name: 'Bangladesh', code: 'BD' },
    { name: 'Belarus', code: 'BY' }, { name: 'Belgium', code: 'BE' }, { name: 'Bolivia', code: 'BO' },
    { name: 'Bosnia and Herzegovina', code: 'BA' }, { name: 'Brazil', code: 'BR' }, { name: 'Bulgaria', code: 'BG' },
    { name: 'Cambodia', code: 'KH' }, { name: 'Canada', code: 'CA' }, { name: 'Chile', code: 'CL' },
    { name: 'China', code: 'CN' }, { name: 'Colombia', code: 'CO' }, { name: 'Costa Rica', code: 'CR' },
    { name: 'Croatia', code: 'HR' }, { name: 'Cuba', code: 'CU' }, { name: 'Cyprus', code: 'CY' },
    { name: 'Czech Republic', code: 'CZ' }, { name: 'Denmark', code: 'DK' }, { name: 'Dominican Republic', code: 'DO' },
    { name: 'Ecuador', code: 'EC' }, { name: 'Egypt', code: 'EG' }, { name: 'Estonia', code: 'EE' },
    { name: 'Ethiopia', code: 'ET' }, { name: 'Finland', code: 'FI' }, { name: 'France', code: 'FR' },
    { name: 'Georgia', code: 'GE' }, { name: 'Germany', code: 'DE' }, { name: 'Ghana', code: 'GH' },
    { name: 'Greece', code: 'GR' }, { name: 'Guatemala', code: 'GT' }, { name: 'Hong Kong', code: 'HK' },
    { name: 'Hungary', code: 'HU' }, { name: 'Iceland', code: 'IS' }, { name: 'India', code: 'IN' },
    { name: 'Indonesia', code: 'ID' }, { name: 'Iran', code: 'IR' }, { name: 'Iraq', code: 'IQ' },
    { name: 'Ireland', code: 'IE' }, { name: 'Israel', code: 'IL' }, { name: 'Italy', code: 'IT' },
    { name: 'Jamaica', code: 'JM' }, { name: 'Japan', code: 'JP' }, { name: 'Jordan', code: 'JO' },
    { name: 'Kazakhstan', code: 'KZ' }, { name: 'Kenya', code: 'KE' }, { name: 'Kuwait', code: 'KW' },
    { name: 'Latvia', code: 'LV' }, { name: 'Lebanon', code: 'LB' }, { name: 'Lithuania', code: 'LT' },
    { name: 'Luxembourg', code: 'LU' }, { name: 'Malaysia', code: 'MY' }, { name: 'Maldives', code: 'MV' },
    { name: 'Malta', code: 'MT' }, { name: 'Mexico', code: 'MX' }, { name: 'Moldova', code: 'MD' },
    { name: 'Monaco', code: 'MC' }, { name: 'Mongolia', code: 'MN' }, { name: 'Morocco', code: 'MA' },
    { name: 'Nepal', code: 'NP' }, { name: 'Netherlands', code: 'NL' }, { name: 'New Zealand', code: 'NZ' },
    { name: 'Nigeria', code: 'NG' }, { name: 'North Korea', code: 'KP' }, { name: 'Norway', code: 'NO' },
    { name: 'Oman', code: 'OM' }, { name: 'Pakistan', code: 'PK' }, { name: 'Panama', code: 'PA' },
    { name: 'Paraguay', code: 'PY' }, { name: 'Peru', code: 'PE' }, { name: 'Philippines', code: 'PH' },
    { name: 'Poland', code: 'PL' }, { name: 'Portugal', code: 'PT' }, { name: 'Qatar', code: 'QA' },
    { name: 'Romania', code: 'RO' }, { name: 'Russia', code: 'RU' }, { name: 'Saudi Arabia', code: 'SA' },
    { name: 'Serbia', code: 'RS' }, { name: 'Singapore', code: 'SG' }, { name: 'Slovakia', code: 'SK' },
    { name: 'Slovenia', code: 'SI' }, { name: 'South Africa', code: 'ZA' }, { name: 'South Korea', code: 'KR' },
    { name: 'Spain', code: 'ES' }, { name: 'Sri Lanka', code: 'LK' }, { name: 'Sweden', code: 'SE' },
    { name: 'Switzerland', code: 'CH' }, { name: 'Taiwan', code: 'TW' }, { name: 'Thailand', code: 'TH' },
    { name: 'Tunisia', code: 'TN' }, { name: 'Turkey', code: 'TR' }, { name: 'Uganda', code: 'UG' },
    { name: 'Ukraine', code: 'UA' }, { name: 'United Arab Emirates', code: 'AE' }, { name: 'United Kingdom', code: 'GB' },
    { name: 'United States', code: 'US' }, { name: 'Uruguay', code: 'UY' }, { name: 'Uzbekistan', code: 'UZ' },
    { name: 'Venezuela', code: 'VE' }, { name: 'Vietnam', code: 'VN' }, { name: 'Zimbabwe', code: 'ZW' },
];

function openGoogleMaps(
  name: string,
  opts?: {
    city?: string;
    country?: string;
    coords?: { latitude: number; longitude: number } | null;
    near?: { latitude: number; longitude: number } | null;
  },
) {
  const hasRealCoords =
    !!opts?.coords && Number.isFinite(opts.coords.latitude) && Number.isFinite(opts.coords.longitude);

  let url: string;
  let webFallback: string;

  if (hasRealCoords) {
    // Search the NAME at the exact spot, so Google opens that eatery's own
    // listing instead of a bare pin or a neighbouring business.
    const { latitude, longitude } = opts!.coords!;
    const text = encodeURIComponent(name);
    webFallback = `https://www.google.com/maps/search/${text}/@${latitude},${longitude},18z`;
    url = Platform.select({
      ios: `comgooglemaps://?q=${text}&center=${latitude},${longitude}&zoom=18`,
      android: `geo:${latitude},${longitude}?q=${text}`,
      default: webFallback,
    }) as string;
  } else {
    // AI-suggested place: search the name near the user so Google resolves the real listing.
    const text = encodeURIComponent([name, opts?.city, opts?.country].filter(Boolean).join(' '));
    const near = opts?.near;
    url = Platform.select({
      ios: `comgooglemaps://?q=${text}`,
      android:
        near && Number.isFinite(near.latitude) && Number.isFinite(near.longitude)
          ? `geo:${near.latitude},${near.longitude}?q=${text}`
          : '',
      default: '',
    }) as string;
    webFallback = `https://www.google.com/maps/search/?api=1&query=${text}`;
  }

  if (url) {
    Linking.canOpenURL(url).then((supported) => {
      if (supported) {
        Linking.openURL(url);
      } else {
        Linking.openURL(webFallback);
      }
    }).catch(() => {
      Linking.openURL(webFallback);
    });
  } else {
    Linking.openURL(webFallback);
  }
}

const PRICE_LABELS: Record<number, string> = { 1: '$', 2: '$$', 3: '$$$', 4: '$$$$' };

export default function SearchScreen() {
  const params = useLocalSearchParams<{ tab?: string; bribePicker?: string; bribeUserId?: string; bribeUserName?: string }>();
  const [activeTab, setActiveTab] = useState<'user' | 'places'>('user');

  useEffect(() => {
    if (params.tab === 'places') setActiveTab('places');
  }, [params.tab]);

  // Handle return from bribe-picker: user picked an invitee from messages,
  // load their favorites and reopen the meal picker
  useEffect(() => {
    if (params.bribePicker === 'true' && params.bribeUserId) {
      const favorites = getUserFavorites(params.bribeUserId);
      if (favorites.length > 0) {
        // MERGE with the user's own added places instead of replacing —
        // places added via "Add a place" must survive the bribe flow.
        setPickerPlaces((prev) => {
          const existingIds = new Set(prev.map((p) => p.id));
          const newFavorites = favorites.filter((f) => !existingIds.has(f.id));
          return [...prev, ...newFavorites];
        });
        setPickerMineAdded(false);
        setPickerPlacesAreBribe(true);
        setPickerBribeUserId(params.bribeUserId ?? null);
        setPickerWinner(null);
        setShowMealPicker(true);
      }
      // Clear the trigger params so repeating this flow with the same
      // invitee re-fires this effect instead of being seen as no change.
      router.setParams({ bribePicker: undefined, bribeUserId: undefined, bribeUserName: undefined });
    }
  }, [params.bribePicker, params.bribeUserId]);

  const [searchQuery, setSearchQuery] = useState('');
  const [showFilterModal, setShowFilterModal] = useState(false);
  const [showCountryPicker, setShowCountryPicker] = useState(false);
  const [showBalance, setShowBalance] = useState(false);
  const [showFavPopup, setShowFavPopup] = useState(false);
  const [showMenuDropdown, setShowMenuDropdown] = useState(false);
  const [showMealPicker, setShowMealPicker] = useState(false);
  const [pickerPlaces, setPickerPlaces] = useState<PickerPlace[]>([]);
  const [pickerMode, setPickerMode] = useState(false);
  const [pickerMineAdded, setPickerMineAdded] = useState(false);
  // True while the picker holds the invitee's bribe foods — survives modal
  // close/reopen, unlike transient UI flags. Drives the bribe button.
  const [pickerPlacesAreBribe, setPickerPlacesAreBribe] = useState(false);
  // The invitee whose "Food to bribe me with" the picker currently holds —
  // passed along so the invitation screen shows only that person.
  const [pickerBribeUserId, setPickerBribeUserId] = useState<string | null>(null);
  // Winner of the last completed shuffle — locks the picker to that result
  // so the user can't close and reshuffle for a different venue.
  const [pickerWinner, setPickerWinner] = useState<PickerPlace | null>(null);

  const [filters, setFilters] = useState({
    country: '' as string,
    sex: [] as string[],
    languages: [] as string[],
    intention: [] as string[],
    minAge: '',
    maxAge: '',
    distance: '',
  });
  const { user: currentUser } = useAuth();
  const { coords: liveCoords } = useUserLocation();
  const { getUnreadCount } = useNotifications();
  useChat();

  const placesSearch = usePlacesSearch();
  const [placeSearchQuery, setPlaceSearchQuery] = useState('');
  const [selectedPlace, setSelectedPlace] = useState<PlaceResult | null>(null);
  const { addToFavorites, removeFromFavorites, isPlaceInFavorites, favoritePlaces } = useFavorites();

  const handleMealPicked = useCallback((place: PickerPlace) => {
    setShowMealPicker(false);
    // Capture the bribe state BEFORE resetting it — the invitation must stay
    // restricted to the invitee whose "Food to bribe me with" was shuffled.
    const isBribe = pickerPlacesAreBribe;
    const bribeUserId = pickerBribeUserId;
    // Personal pick flow completed — the pool is no longer the invitee's bribe foods
    setPickerPlacesAreBribe(false);
    setPickerMineAdded(false);
    setPickerBribeUserId(null);
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    router.push({
      pathname: '/create-invitation' as any,
      params: {
        placeName: place.name,
        placeAddress: place.city,
        placeId: place.id,
        // Explicit 'true'/'false' so a stale param from an earlier bribe
        // flow can't leak into a normal invitation (params merge on tabs).
        bribePick: isBribe ? 'true' : 'false',
        bribeUserId: isBribe && bribeUserId ? bribeUserId : undefined,
      },
    });
  }, [pickerPlacesAreBribe, pickerBribeUserId]);

  const handleAddPickerPlace = useCallback(() => {
    setShowMealPicker(false);
    setPickerMode(true);
    setActiveTab('places');
  }, []);

  const handleRemovePickerPlace = useCallback((id: string) => {
    setPickerPlaces((prev) => prev.filter((p) => p.id !== id));
    // Removing the chosen venue means the pool is being rebuilt — unlock the pick
    setPickerWinner((prev) => (prev?.id === id ? null : prev));
  }, []);

  const handleShuffleComplete = useCallback((place: PickerPlace | null) => {
    // null = picker dismissed via X — discard the outcome so the picker
    // resets back to its original state on the next open.
    setPickerWinner(place);
  }, []);

  const handleInviteePick = useCallback((places: PickerPlace[]) => {
    setShowMealPicker(false);
    if (places.length > 0) {
      const first = places[0];
      console.log('[handleInviteePick] bribe places:', pickerPlacesAreBribe);
      router.push({
        pathname: '/(tabs)/messages' as any,
        params: {
          fromInvitation: 'true',
          // Explicit 'true'/'false' so a stale param from an earlier bribe
          // push can't leak into a normal invitation (params merge on tabs).
          bribePick: pickerPlacesAreBribe ? 'true' : 'false',
          // Bribe flow: restrict the invitation screen to the chosen invitee only
          bribeUserId: pickerPlacesAreBribe ? pickerBribeUserId ?? undefined : undefined,
          // Picker invitee flow: no invitation summary card at the top
          fromPicker: 'true',
          // Full pool travels with the invitation so the invitee can shuffle it
          pickerPlacesJson: JSON.stringify(places),
          placeName: first.name,
          placeAddress: first.city,
          placeId: first.id,
        },
      });
    }
  }, [pickerPlacesAreBribe, pickerBribeUserId]);

  const handleBribeMe = useCallback(() => {
    setShowMealPicker(false);
    router.push({
      pathname: '/(tabs)/messages' as any,
      params: { fromBribePicker: 'true' },
    });
  }, []);

  const handleAddMine = useCallback(() => {
    // Load the current user's own favorites and append to picker places
    const myFavPlaces: PickerPlace[] = favoritePlaces.map((p) => ({
      id: `mine-${p.place_id}`,
      name: p.name,
      emoji: p.cuisineEmoji ?? '🍽️',
      city: p.city ?? p.vicinity ?? '',
      rating: p.rating ?? undefined,
      priceLevel: p.price_level ?? undefined,
    }));
    if (myFavPlaces.length === 0) {
      // No favorites yet — send them to places tab to add some
      setPickerMode(true);
      setActiveTab('places');
      setShowMealPicker(false);
      return;
    }
    setPickerPlaces((prev) => {
      // Avoid duplicates by id
      const existingIds = new Set(prev.map((p) => p.id));
      return [...prev, ...myFavPlaces.filter((p) => !existingIds.has(p.id))];
    });
    setPickerMineAdded(true);
  }, [favoritePlaces]);

  const handlePlaceSearch = useCallback(() => {
    const query = placeSearchQuery.trim();
    if (query.length > 0) {
      placesSearch.search(query);
    }
  }, [placeSearchQuery, placesSearch]);

  const searchOnGoogleMaps = () => {
    openGoogleMaps(placeSearchQuery.trim(), {
      near: liveCoords ? { latitude: liveCoords.latitude, longitude: liveCoords.longitude } : null,
    });
  };

  const handleUserPress = (user: User) => {
    router.push({ pathname: '/user-profile' as any, params: { userId: user.id } });
  };


  const unreadCount = getUnreadCount();

  // Cupid preferences (set on the cupid page) are the base filter for the
  // people list: only show the sex the user is interested in, within their
  // age range. The manual filter modal narrows the list further on top.
  const cupidActive = currentUser?.hasCompletedCupid === true && currentUser.interestedIn !== undefined;
  const cupidAgeRange = cupidActive ? currentUser.preferences?.ageRange : undefined;
  const cupidMaxDistance = cupidActive ? currentUser.preferences?.maxDistance : undefined;
  // "Any distance" checkbox on the cupid page — show everyone, no distance cap.
  const cupidAnyDistance = cupidActive ? currentUser.preferences?.anyDistance === true : false;
  // Prefer coordinates stored on the user (captured at cupid save); fall back
  // to live detection on web. Distance filtering is skipped (fail-open) when
  // either side has no coordinates. Real (mock) coordinates are used as-is —
  // a user in Malaysia genuinely won't see users pinned to San Francisco.
  const myCoords =
    currentUser?.latitude != null && currentUser?.longitude != null
      ? { latitude: currentUser.latitude, longitude: currentUser.longitude }
      : liveCoords;
  const userDistanceFromMe = (user: User): number | null => {
    if (!myCoords || user.latitude == null || user.longitude == null) return null;
    return distanceMiles(myCoords, { latitude: user.latitude, longitude: user.longitude });
  };

  const filteredUsers = mockUsers.filter(user => {
    if (user.id === currentUser?.id) return false;
    const matchesSearch = user.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
      user.location.toLowerCase().includes(searchQuery.toLowerCase());
    const matchesCountry = !filters.country || (user.country !== undefined && user.country.toLowerCase() === filters.country.toLowerCase());
    const matchesSex = filters.sex.length === 0 || (user.sex !== undefined && filters.sex.includes(user.sex));
    const matchesIntention = filters.intention.length === 0 || (user.intention !== undefined && filters.intention.includes(user.intention));
    const matchesLanguages = filters.languages.length === 0 || filters.languages.some(lang => user.languages?.includes(lang));
    const minAge = filters.minAge ? parseInt(filters.minAge) : null;
    const maxAge = filters.maxAge ? parseInt(filters.maxAge) : null;
    const matchesAge = (!minAge || (user.age != null && user.age >= minAge)) && (!maxAge || (user.age != null && user.age <= maxAge));
    const matchesCupidSex = !cupidActive || (user.sex !== undefined && (
      currentUser.interestedIn === 'F'
        ? /^f/i.test(user.sex)
        : /^m/i.test(user.sex)
    ));
    const matchesCupidAge = !cupidAgeRange || (user.age != null && user.age >= cupidAgeRange[0] && user.age <= cupidAgeRange[1]);
    const userDistance = userDistanceFromMe(user);
    const matchesCupidDistance =
      cupidAnyDistance ||
      !cupidMaxDistance ||
      userDistance === null ||
      userDistance <= cupidMaxDistance;
    return matchesSearch && matchesCountry && matchesSex && matchesIntention && matchesLanguages && matchesAge && matchesCupidSex && matchesCupidAge && matchesCupidDistance;
  });

  const renderUser = useCallback(({ item }: { item: User }) => {
    return <UserCard user={item} onPress={() => handleUserPress(item)} isGridView={true} />;
  }, []);


  return (
    <SafeAreaView style={styles.container}>
      <View style={styles.header}>
        <View style={styles.titleContainer}>
          <Text style={styles.title}>Just Meal Up</Text>
          <View style={styles.headerActions}>
            <TouchableOpacity style={styles.balanceButton} onPress={() => setShowMenuDropdown(!showMenuDropdown)}>
              <Menu size={22} color="#000000" />
            </TouchableOpacity>
            <TouchableOpacity style={styles.notificationButton}>
              <Heart size={24} color="#FF6B35" fill={unreadCount > 0 ? "#FF6B35" : "none"} />
              {unreadCount > 0 && (
                <View style={styles.notificationBadge}>
                  <Text style={styles.notificationBadgeText}>{unreadCount}</Text>
                </View>
              )}
            </TouchableOpacity>
          </View>
        </View>
        {activeTab === 'user' && (
          <View style={styles.searchContainer}>
            <View style={styles.searchInputContainer}>
              <TextInput
                style={styles.searchInput}
                placeholder="Search"
                value={searchQuery}
                onChangeText={setSearchQuery}
                placeholderTextColor="#666666"
              />
              <Search size={20} color="#000000" />
            </View>
            <TouchableOpacity style={styles.filterButton} onPress={() => setShowFilterModal(true)}>
              <Filter size={20} color="#000000" />
            </TouchableOpacity>
          </View>
        )}
        <View style={styles.tabContainer}>
          <TouchableOpacity 
            style={[styles.tab, styles.tabLeft, activeTab === 'user' && styles.activeTab]}
            onPress={() => setActiveTab('user')}
          >
            <Text style={[styles.tabText, activeTab === 'user' && styles.activeTabText]}>User</Text>
          </TouchableOpacity>
          <TouchableOpacity 
            style={[styles.tab, styles.tabRight, activeTab === 'places' && styles.activeTab]}
            onPress={() => setActiveTab('places')}
          >
            <Text style={[styles.tabText, activeTab === 'places' && styles.activeTabText]}>Places</Text>
          </TouchableOpacity>
        </View>
      </View>
      {activeTab === 'user' && (
        <FlatList
          key="users-list"
          data={filteredUsers}
          renderItem={renderUser}
          keyExtractor={(item) => item.id}
          numColumns={3}
          showsVerticalScrollIndicator={false}
          contentContainerStyle={styles.listContent}
          columnWrapperStyle={styles.row}
          ListEmptyComponent={
            <View style={styles.emptyState}>
              <Heart size={40} color="#FF6B35" />
              <Text style={styles.emptyStateTitle}>No people found</Text>
              <Text style={styles.emptyStateText}>
                No one matches your cupid preferences and filters yet. Try widening the age range or distance.
              </Text>
            </View>
          }
        />
      )}
      {activeTab === 'places' && (
        <View style={styles.placesContainer}>
          <View style={styles.placesSearchRow}>
            <TouchableOpacity
              style={styles.placesSearchInputWrap}
              activeOpacity={1}
              onPress={() => {
                // Focus is handled by TextInput being inside; this just gives a fallback touch target
              }}
            >
              <TextInput
                style={styles.placesSearchInput}
                placeholder='Search cuisines... or use "exact name"'
                placeholderTextColor={Colors.textLight}
                value={placeSearchQuery}
                onChangeText={setPlaceSearchQuery}
                onSubmitEditing={handlePlaceSearch}
                returnKeyType="search"
              />
              {placeSearchQuery.length > 0 && (
                <TouchableOpacity onPress={() => { setPlaceSearchQuery(''); placesSearch.clearResults(); }}>
                  <X size={16} color={Colors.textLight} />
                </TouchableOpacity>
              )}
              <TouchableOpacity onPress={handlePlaceSearch} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
                <Search size={18} color={Colors.textLight} />
              </TouchableOpacity>
            </TouchableOpacity>
          </View>

          {pickerMode ? (
            <View style={styles.pickerModeBar}>
              <Text style={styles.pickerModeText}>
                {pickerPlaces.length > 0
                  ? `${pickerPlaces.length} place${pickerPlaces.length === 1 ? '' : 's'} added — tap a place for details`
                  : 'Tap a place to see its details first'}
              </Text>
              <View style={{ flexDirection: 'row', gap: 8 }}>
                <TouchableOpacity
                  style={styles.pickerModeCancelBtn}
                  onPress={() => { setPickerMode(false); }}
                  activeOpacity={0.7}
                >
                  <Text style={styles.pickerModeCancelText}>Cancel</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={styles.pickerModeDoneBtn}
                  onPress={() => {
                    setPickerMode(false);
                    setShowMealPicker(true);
                  }}
                  activeOpacity={0.7}
                >
                  <Text style={styles.pickerModeDoneText}>Done</Text>
                </TouchableOpacity>
              </View>
            </View>
          ) : (
            <TouchableOpacity
              style={styles.placesAddButton}
              onPress={() => router.push('/create-invitation' as any)}
              activeOpacity={0.7}
            >
              <Plus size={16} color={Colors.primary} />
              <Text style={styles.placesAddButtonText}>Add a place</Text>
            </TouchableOpacity>
          )}

          {placesSearch.isLoading ? (
            <View style={styles.placesLoading}>
              <ActivityIndicator size="large" color={Colors.primary} />
              <Text style={styles.placesLoadingText}>Finding the best places...</Text>
            </View>
          ) : placesSearch.data && placesSearch.data.results.length > 0 ? (
            <FlatList
              data={placesSearch.data.results}
              keyExtractor={(item) => item.place.id}
              renderItem={({ item }) => {
                const isInPicker = pickerPlaces.some((p) => p.id === item.place.id);
                // Real straight-line distance from the user's live coords —
                // works for cached results too (coords are stored per place).
                const loc = placesSearch.locationCoords;
                const hasCoords = item.place.latitude !== 0 || item.place.longitude !== 0;
                const dist = loc && hasCoords
                  ? haversineKm(loc.latitude, loc.longitude, item.place.latitude, item.place.longitude)
                  : null;
                const distLabel = dist != null ? ` \u00b7 ${formatDistanceKm(dist)} away` : '';
                return (
                <TouchableOpacity
                  style={[styles.placeCard, pickerMode && isInPicker && styles.placeCardInPicker]}
                  onPress={() => setSelectedPlace(item)}
                  activeOpacity={0.7}
                >
                  <View style={styles.placeCardHeader}>
                    <Text style={styles.placeCardEmoji}>{item.place.cuisineEmoji || '🍽️'}</Text>
                    <View style={styles.placeCardInfo}>
                      <Text style={styles.placeCardName} numberOfLines={1}>{item.place.name}</Text>
                      <View style={styles.placeCardLocationRow}>
                        <MapPin size={12} color={Colors.textLight} /><Text style={styles.placeCardLocationText} numberOfLines={1}>{item.place.city}{item.place.country ? `, ${item.place.country}` : ''}{distLabel}</Text>
                      </View>
                    </View>
                    {item.place.rating > 0 && (
                      <View style={styles.placeCardRating}>
                        <Text style={styles.placeCardRatingText}>{item.place.rating.toFixed(1)}</Text>
                      </View>
                    )}
                  </View>
                  {item.description ? (
                    <Text style={styles.placeCardDescription} numberOfLines={2}>{item.description}</Text>
                  ) : null}
                  <View style={styles.placeCardBottom}>
                    <View style={styles.placeCardTags}>
                      {item.place.priceLevel > 0 && (
                        <Text style={styles.placeCardPrice}>{PRICE_LABELS[item.place.priceLevel] || ''}</Text>
                      )}
                      {item.place.placeType.slice(0, 2).map((t: string) => (
                        <View key={t} style={styles.placeCardTag}>
                          <Text style={styles.placeCardTagText}>{t}</Text>
                        </View>
                      ))}
                    </View>
                    <View style={styles.placeCardActions}>
                      <TouchableOpacity
                        onPress={(e) => {
                          e.stopPropagation?.();
                          const placeId = item.place.id;
                          if (isPlaceInFavorites(placeId)) {
                            removeFromFavorites(placeId);
                          } else {
                            addToFavorites({
                              place_id: placeId,
                              name: item.place.name,
                              city: item.place.city,
                              country: item.place.country,
                              latitude: item.place.latitude,
                              longitude: item.place.longitude,
                              googleMapsUrl: item.place.googleMapsUrl,
                              cuisineEmoji: item.place.cuisineEmoji,
                              rating: item.place.rating,
                              price_level: item.place.priceLevel,
                            });
                            setShowFavPopup(true);
                          }
                        }}
                        hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                      >
                        <Heart
                          size={16}
                          color="#FF2D55"
                          fill={isPlaceInFavorites(item.place.id) ? '#FF2D55' : 'none'}
                        />
                      </TouchableOpacity>
                      <TouchableOpacity
                        onPress={() => setSelectedPlace(item)}
                        hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                      >
                        <Map size={14} color={Colors.textLight} />
                      </TouchableOpacity>
                    </View>
                  </View>
                </TouchableOpacity>
              );}}
              showsVerticalScrollIndicator={false}
              contentContainerStyle={styles.placesList}
              ListHeaderComponent={
                <>
                {placesSearch.data.saved || placesSearch.data.fromGoogle ? (
                  <Text style={styles.placesNoticeText}>
                    {placesSearch.data.results.length} places
                    {placesSearch.data.saved ? '' : ' from Google Maps'}, nearest first
                    {placesSearch.data.saved ? ' · Data: Overture Maps Foundation' : ''}
                  </Text>
                ) : null}
                {placesSearch.data.notice || placesSearch.data.mapOnly || placesSearch.quotaExceeded ? (
                  <Text style={styles.placesNoticeText}>
                    {[
                      placesSearch.data.notice,
                      placesSearch.quotaExceeded
                        ? "Today's AI search limit is used up — only map results are showing."
                        : placesSearch.data.mapOnly
                        ? 'AI search is unavailable right now — only map results are showing.'
                        : null,
                    ].filter(Boolean).join(' ')}
                    {' '}
                    <Text style={styles.placesAddButtonText} onPress={searchOnGoogleMaps}>
                      Search Google Maps
                    </Text>
                  </Text>
                ) : null}
                </>
              }
              ListFooterComponent={
                placesSearch.data.more && placesSearch.data.results.length > 0 ? (
                  <TouchableOpacity style={styles.placesAddButton} onPress={placesSearch.findMore} disabled={placesSearch.isFindingMore} activeOpacity={0.7}>
                    {placesSearch.isFindingMore ? <ActivityIndicator size="small" color={Colors.primary} /> : <Map size={16} color={Colors.primary} />}
                    <Text style={styles.placesAddButtonText}>Find more on Google Maps</Text>
                  </TouchableOpacity>
                ) : undefined
              }
            />
          ) : placesSearch.data && placesSearch.data.results.length === 0 ? (
            <View style={styles.placesEmpty}>
              <UtensilsCrossed size={40} color={Colors.textLight} />
              <Text style={styles.placesEmptyText}>No places found</Text>
              <Text style={styles.placesEmptySubtext}>
                {[
                  placesSearch.data.notice ?? 'Try a different search',
                  placesSearch.quotaExceeded
                    ? "Today's AI search limit is used up — only map results are searched."
                    : placesSearch.data.mapOnly
                    ? 'AI search is unavailable right now — only map results were searched.'
                    : null,
                ].filter(Boolean).join(' ')}
              </Text>
              {placesSearch.data.needsLocation && (
                <TouchableOpacity style={styles.placesAddButton} onPress={handlePlaceSearch} activeOpacity={0.7}>
                  <MapPin size={16} color={Colors.primary} />
                  <Text style={styles.placesAddButtonText}>Turn on location</Text>
                </TouchableOpacity>
              )}
              {placesSearch.data.more ? (
                <TouchableOpacity style={styles.placesAddButton} onPress={placesSearch.findMore} disabled={placesSearch.isFindingMore} activeOpacity={0.7}>
                  {placesSearch.isFindingMore ? <ActivityIndicator size="small" color={Colors.primary} /> : <Map size={16} color={Colors.primary} />}
                  <Text style={styles.placesAddButtonText}>Find more on Google Maps</Text>
                </TouchableOpacity>
              ) : null}
              <TouchableOpacity style={styles.placesAddButton} onPress={searchOnGoogleMaps} activeOpacity={0.7}>
                <Map size={16} color={Colors.primary} />
                <Text style={styles.placesAddButtonText}>Search Google Maps</Text>
              </TouchableOpacity>
            </View>
          ) : (
            <View style={styles.placesEmpty}>
              <UtensilsCrossed size={40} color={Colors.primary} />
              <Text style={styles.placesEmptyTitle}>Discover Places to Eat</Text>
              <Text style={styles.placesEmptySubtext}>Search for any cuisine or dish to find great restaurants</Text>
            </View>
          )}
        </View>
      )}

      {selectedPlace && (() => {
        const isPlaceInPicker = pickerPlaces.some((p) => p.id === selectedPlace.place.id);
        return (
        <View style={styles.detailOverlay}>
          <View style={styles.detailBackdrop} />
          <View style={styles.detailSheet}>
            <TouchableOpacity
              style={styles.detailClose}
              onPress={() => setSelectedPlace(null)}
            >
              <X size={22} color={Colors.text} />
            </TouchableOpacity>

            <ScrollView style={styles.detailBody} showsVerticalScrollIndicator={false}>
              <Text style={styles.detailEmoji}>{selectedPlace.place.cuisineEmoji || '🍽️'}</Text>
              <Text style={styles.detailName}>{selectedPlace.place.name}</Text>
              <View style={styles.detailCityCountryRow}>
                <MapPin size={12} color={Colors.textLight} /><Text style={styles.detailCityCountryText}>{selectedPlace.place.city}, {selectedPlace.place.country}</Text>
              </View>
              <Text style={styles.detailAddressHint}>Tap Maps for exact location</Text>

              {selectedPlace.place.rating > 0 && (
                <View style={styles.detailMeta}>
                  <Text style={styles.detailRating}>★ {selectedPlace.place.rating.toFixed(1)}</Text>
                  {selectedPlace.place.priceLevel > 0 && (
                    <Text style={styles.detailPrice}>{PRICE_LABELS[selectedPlace.place.priceLevel]}</Text>
                  )}
                </View>
              )}

              <Text style={styles.detailDescription}>{selectedPlace.description}</Text>

              {selectedPlace.place.placeType.length > 0 && (
                <View style={styles.detailTags}>
                  {selectedPlace.place.placeType.map((t: string) => (
                    <View key={t} style={styles.detailTag}>
                      <Text style={styles.detailTagText}>{t}</Text>
                    </View>
                  ))}
                </View>
              )}
            </ScrollView>

            <View style={styles.detailActions}>
              <TouchableOpacity
                style={styles.detailMapsButton}
                onPress={() => {
                  const p = selectedPlace.place;
                  // Google and saved results carry their own Maps link.
                  if ((p.id.startsWith('g-') || p.id.startsWith('ov-')) && p.googleMapsUrl) {
                    void Linking.openURL(p.googleMapsUrl);
                    return;
                  }
                  openGoogleMaps(p.name, {
                    city: p.city,
                    country: p.country,
                    coords: p.id.startsWith('osm-')
                      ? { latitude: p.latitude, longitude: p.longitude }
                      : null,
                    near: liveCoords
                      ? { latitude: liveCoords.latitude, longitude: liveCoords.longitude }
                      : null,
                  });
                }}
                activeOpacity={0.7}
              >
                <Map size={18} color={Colors.primary} />
                <Text style={styles.detailMapsButtonText}>Maps</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[
                  styles.detailFavButton,
                  isPlaceInFavorites(selectedPlace.place.id) && styles.detailFavButtonActive,
                ]}
                onPress={() => {
                  const placeId = selectedPlace.place.id;
                  if (isPlaceInFavorites(placeId)) {
                    removeFromFavorites(placeId);
                  } else {
                    addToFavorites({
                      place_id: placeId,
                      name: selectedPlace.place.name,
                      city: selectedPlace.place.city,
                      country: selectedPlace.place.country,
                      latitude: selectedPlace.place.latitude,
                      longitude: selectedPlace.place.longitude,
                      googleMapsUrl: selectedPlace.place.googleMapsUrl,
                      cuisineEmoji: selectedPlace.place.cuisineEmoji,
                      rating: selectedPlace.place.rating,
                      price_level: selectedPlace.place.priceLevel,
                    });
                    setShowFavPopup(true);
                  }
                }}
                activeOpacity={0.7}
              >
                <Heart
                  size={18}
                  color="#FF2D55"
                  fill={isPlaceInFavorites(selectedPlace.place.id) ? '#FF2D55' : 'none'}
                />
              </TouchableOpacity>
              {pickerMode ? (
                <TouchableOpacity
                  style={[
                    styles.detailInviteButton,
                    isPlaceInPicker && { backgroundColor: Colors.surface, borderWidth: 1.5, borderColor: Colors.primary },
                  ]}
                  onPress={() => {
                    const newPlace: PickerPlace = {
                      id: selectedPlace.place.id,
                      name: selectedPlace.place.name,
                      emoji: selectedPlace.place.cuisineEmoji || '🍽️',
                      city: selectedPlace.place.city,
                      address: selectedPlace.place.address || undefined,
                      rating: selectedPlace.place.rating,
                      priceLevel: selectedPlace.place.priceLevel,
                      description: selectedPlace.description,
                      tags: selectedPlace.place.placeType,
                    };
                    if (isPlaceInPicker) {
                      setPickerPlaces((prev) => prev.filter((p) => p.id !== newPlace.id));
                    } else {
                      setPickerPlaces((prev) => [...prev, newPlace]);
                    }
                  }}
                  activeOpacity={0.7}
                >
                  {isPlaceInPicker ? (
                    <Trash2 size={18} color={Colors.primary} />
                  ) : (
                    <Plus size={18} color="#FFFFFF" />
                  )}
                  <Text
                    style={[
                      styles.detailInviteButtonText,
                      isPlaceInPicker && { color: Colors.primary },
                    ]}
                  >
                    {isPlaceInPicker ? 'Remove from Picker' : 'Add to Picker'}
                  </Text>
                </TouchableOpacity>
              ) : (
                <TouchableOpacity
                  style={styles.detailInviteButton}
                  onPress={() => {
                    setSelectedPlace(null);
                    router.push({
                      pathname: '/create-invitation' as any,
                      params: {
                        placeName: selectedPlace.place.name,
                        placeAddress: selectedPlace.place.address || `${selectedPlace.place.city}, ${selectedPlace.place.country}`,
                      },
                    });
                  }}
                  activeOpacity={0.7}
                >
                  <Send size={18} color="#FFFFFF" />
                  <Text style={styles.detailInviteButtonText}>Invite to Eat</Text>
                </TouchableOpacity>
              )}
            </View>
          </View>
        </View>
        );
      })()}

      {showMenuDropdown && (
        <TouchableOpacity
          style={styles.menuBackdrop}
          activeOpacity={1}
          onPress={() => setShowMenuDropdown(false)}
        />
      )}
      {showMenuDropdown && (
        <View style={styles.menuDropdown} pointerEvents="auto">
          <TouchableOpacity
            style={styles.menuItem}
            onPress={() => { setShowMenuDropdown(false); setShowBalance(true); }}
          >
            <Wallet size={18} color="#000000" />
            <Text style={styles.menuItemText}>My balance</Text>
          </TouchableOpacity>
          <View style={styles.menuDivider} />
          <TouchableOpacity
            style={styles.menuItem}
            onPress={() => { setShowMenuDropdown(false); setShowMealPicker(true); }}
          >
            <Sparkles size={18} color="#FF6B35" />
            <Text style={styles.menuItemText}>Meal picker (Surprise me)</Text>
          </TouchableOpacity>
        </View>
      )}

      {showBalance && (
        <BalanceModal onClose={() => setShowBalance(false)} />
      )}

      <MealPickerModal
        visible={showMealPicker}
        places={pickerPlaces}
        bribeMode={pickerPlacesAreBribe}
        mineAdded={pickerMineAdded}
        onClose={() => {
          // X after a place was chosen wipes everything — choices, bribe
          // flags and the locked winner — so the picker reopens in its
          // original state (empty pool, bribe button back).
          if (pickerWinner) {
            setPickerPlaces([]);
            setPickerPlacesAreBribe(false);
            setPickerMineAdded(false);
            setPickerWinner(null);
          }
          setShowMealPicker(false);
        }}
        onAddPlace={handleAddPickerPlace}
        onRemovePlace={handleRemovePickerPlace}
        onRefresh={() => {
          // Header refresh button — wipe everything for a fresh start:
          // pool, bribe flags and any locked winner.
          setPickerPlaces([]);
          setPickerPlacesAreBribe(false);
          setPickerMineAdded(false);
          setPickerWinner(null);
        }}
        onPick={handleMealPicked}
        lockedWinner={pickerWinner}
        onShuffleComplete={handleShuffleComplete}
        onInviteePick={handleInviteePick}
        onBribeMe={handleBribeMe}
        onAddMine={handleAddMine}
        hasMineFavorites={favoritePlaces.length > 0}
      />

      <SuccessPopup
        visible={showFavPopup}
        message={`Added to Food to bribe me with. \uD83C\uDF55`}
        onHide={() => setShowFavPopup(false)}
        duration={2500}
      />

      {showFilterModal && (
        <View style={styles.modalOverlay}>
          <View style={styles.modalContent}>
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle}>Filters</Text>
              <TouchableOpacity onPress={() => setShowFilterModal(false)} style={styles.closeButton}>
                <X size={24} color="#000000" />
              </TouchableOpacity>
            </View>
            <ScrollView style={styles.modalBody} showsVerticalScrollIndicator={false}>
              <View style={styles.filterSection}>
                <Text style={styles.filterLabel}>Country</Text>
                <TouchableOpacity
                  style={styles.dropdownButton}
                  onPress={() => setShowCountryPicker(!showCountryPicker)}
                  activeOpacity={0.7}
                >
                  <Text style={[styles.dropdownButtonText, !filters.country && styles.dropdownPlaceholder]}>
                    {filters.country ? COUNTRIES.find(c => c.code === filters.country)?.name : 'All Countries'}
                  </Text>
                  <ChevronDown size={18} color="#FF6B35" />
                </TouchableOpacity>
              </View>
              <View style={styles.filterSection}>
                <Text style={styles.filterLabel}>Distance</Text>
                <TextInput style={styles.distanceInput} placeholder="Distance in miles" value={filters.distance} onChangeText={(text) => setFilters({...filters, distance: text})} keyboardType="numeric" placeholderTextColor="#999999" />
              </View>
              <View style={styles.filterSection}>
                <Text style={styles.filterLabel}>Age Range</Text>
                <View style={styles.ageInputs}>
                  <View style={styles.ageInput}>
                    <Text style={styles.ageInputLabel}>Min</Text>
                    <TextInput style={styles.ageInputField} placeholder="18" value={filters.minAge} onChangeText={(text) => setFilters({...filters, minAge: text})} keyboardType="numeric" placeholderTextColor="#999999" />
                  </View>
                  <Text style={styles.ageRangeSeparator}>-</Text>
                  <View style={styles.ageInput}>
                    <Text style={styles.ageInputLabel}>Max</Text>
                    <TextInput style={styles.ageInputField} placeholder="99" value={filters.maxAge} onChangeText={(text) => setFilters({...filters, maxAge: text})} keyboardType="numeric" placeholderTextColor="#999999" />
                  </View>
                </View>
              </View>
              <View style={styles.filterSection}>
                <Text style={styles.filterLabel}>Sex</Text>
                <View style={styles.checkboxGroup}>
                  {['Male', 'Female', 'Other'].map((sex) => (
                    <TouchableOpacity key={sex} style={styles.checkbox} onPress={() => {
                      const newSex = filters.sex.includes(sex) ? filters.sex.filter(s => s !== sex) : [...filters.sex, sex];
                      setFilters({...filters, sex: newSex});
                    }}>
                      <View style={[styles.checkboxBox, filters.sex.includes(sex) && styles.checkboxBoxActive]}>
                        {filters.sex.includes(sex) && <View style={styles.checkboxCheck} />}
                      </View>
                      <Text style={styles.checkboxLabel}>{sex}</Text>
                    </TouchableOpacity>
                  ))}
                </View>
              </View>
              <View style={styles.filterSection}>
                <Text style={styles.filterLabel}>Language</Text>
                <View style={styles.checkboxGroup}>
                  {['English', 'Spanish', 'French', 'German', 'Chinese', 'Japanese', 'Korean'].map((lang) => (
                    <TouchableOpacity key={lang} style={styles.checkbox} onPress={() => {
                      const newLang = filters.languages.includes(lang) ? filters.languages.filter(l => l !== lang) : [...filters.languages, lang];
                      setFilters({...filters, languages: newLang});
                    }}>
                      <View style={[styles.checkboxBox, filters.languages.includes(lang) && styles.checkboxBoxActive]}>
                        {filters.languages.includes(lang) && <View style={styles.checkboxCheck} />}
                      </View>
                      <Text style={styles.checkboxLabel}>{lang}</Text>
                    </TouchableOpacity>
                  ))}
                </View>
              </View>
              <View style={styles.filterSection}>
                <Text style={styles.filterLabel}>Intention</Text>
                <View style={styles.checkboxGroup}>
                  {(['make_new_friends', 'relationship', 'casual', 'marriage', 'open_marriage', 'figuring_it_out'] as const).map((intention) => {
                    const labels: Record<string, string> = { make_new_friends: 'Make New Friends', relationship: 'Relationship', casual: 'Casual', marriage: 'Marriage', open_marriage: 'Open Marriage', figuring_it_out: 'Figuring It Out' };
                    return (
                      <TouchableOpacity key={intention} style={styles.checkbox} onPress={() => {
                        const newIntention = filters.intention.includes(intention) ? filters.intention.filter(i => i !== intention) : [...filters.intention, intention];
                        setFilters({...filters, intention: newIntention});
                      }}>
                        <View style={[styles.checkboxBox, filters.intention.includes(intention) && styles.checkboxBoxActive]}>
                          {filters.intention.includes(intention) && <View style={styles.checkboxCheck} />}
                        </View>
                        <Text style={styles.checkboxLabel}>{labels[intention]}</Text>
                      </TouchableOpacity>
                    );
                  })}
                </View>
              </View>
            </ScrollView>
            {showCountryPicker && (
              <View style={styles.countryPickerOverlay}>
                <View style={styles.countryPickerHeader}>
                  <Text style={styles.countryPickerTitle}>Select Country</Text>
                  <TouchableOpacity onPress={() => setShowCountryPicker(false)}>
                    <X size={22} color="#000" />
                  </TouchableOpacity>
                </View>
                <ScrollView style={styles.countryScrollList} showsVerticalScrollIndicator={false}>
                  {COUNTRIES.map((c) => (
                    <TouchableOpacity
                      key={c.code}
                      style={[styles.countryOption, filters.country === c.code && styles.countryOptionActive]}
                      onPress={() => { setFilters({...filters, country: c.code}); setShowCountryPicker(false); }}
                    >
                      <Text style={[styles.countryOptionText, filters.country === c.code && styles.countryOptionTextActive]}>{c.name}</Text>
                    </TouchableOpacity>
                  ))}
                </ScrollView>
              </View>
            )}
            <View style={styles.modalFooter}>
              <TouchableOpacity style={styles.clearButton} onPress={() => setFilters({ country: '', sex: [], languages: [], intention: [], minAge: '', maxAge: '', distance: '' })}>
                <Text style={styles.clearButtonText}>Clear All</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.applyButton} onPress={() => setShowFilterModal(false)}>
                <Text style={styles.applyButtonText}>Apply Filters</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  header: { paddingHorizontal: 16, paddingVertical: 24, paddingBottom: 16, backgroundColor: '#FFF8E7' },
  titleContainer: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 20, zIndex: 30, elevation: 30 },
  headerActions: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  balanceButton: { padding: 8, borderRadius: 20, backgroundColor: '#FFF8E7', borderWidth: 1, borderColor: '#888888' },
  menuBackdrop: { position: 'absolute' as const, top: 0, left: 0, right: 0, bottom: 0, zIndex: 998, elevation: 998 },
  menuDropdown: { position: 'absolute' as const, top: 100, right: 16, backgroundColor: '#FFFFFF', borderRadius: 14, paddingVertical: 6, minWidth: 220, borderWidth: 1, borderColor: '#E0E0E0', zIndex: 999, elevation: 999, shadowColor: '#000000', shadowOffset: { width: 0, height: 4 }, shadowOpacity: 0.15, shadowRadius: 12 },
  menuItem: { flexDirection: 'row', alignItems: 'center', paddingVertical: 12, paddingHorizontal: 16, gap: 12 },
  menuItemText: { fontSize: 15, fontWeight: '500', color: '#000000' },
  menuDivider: { height: 1, backgroundColor: '#F0F0F0', marginHorizontal: 16, marginVertical: 2 },
  title: { fontSize: 28, fontWeight: '800', color: '#000000' },
  notificationButton: { padding: 8, borderRadius: 20, backgroundColor: '#FFF8E7', borderWidth: 1, borderColor: '#888888', position: 'relative' },
  notificationBadge: { position: 'absolute', bottom: -2, left: -2, backgroundColor: '#FF4444', borderRadius: 10, minWidth: 20, height: 20, justifyContent: 'center', alignItems: 'center', borderWidth: 2, borderColor: '#FFF8E7' },
  notificationBadgeText: { color: '#FFFFFF', fontSize: 12, fontWeight: '600' },
  searchContainer: { flexDirection: 'row', alignItems: 'center', marginBottom: 16 },
  searchInputContainer: { flex: 1, flexDirection: 'row', alignItems: 'center', backgroundColor: '#FFF8E7', borderRadius: 12, paddingHorizontal: 12, paddingVertical: 12, marginRight: 8, borderWidth: 1, borderColor: '#888888' },
  searchInput: { flex: 1, marginRight: 8, fontSize: 16, color: '#000000' },
  filterButton: { backgroundColor: '#FFF8E7', borderRadius: 12, padding: 12, borderWidth: 1, borderColor: '#888888' },
  listContent: { paddingBottom: 20, paddingHorizontal: 4 },
  emptyState: { alignItems: 'center', paddingVertical: 60, paddingHorizontal: 32, gap: 10 },
  emptyStateTitle: { fontSize: 18, fontWeight: '700', color: '#000000', marginTop: 6 },
  emptyStateText: { fontSize: 14, color: '#666666', textAlign: 'center', lineHeight: 20 },
  row: { justifyContent: 'space-between', paddingHorizontal: 4 },
  tabContainer: { flexDirection: 'row', borderWidth: 1, borderColor: '#888888', borderRadius: 12, overflow: 'hidden' },
  tab: { flex: 1, paddingVertical: 12, paddingHorizontal: 24, backgroundColor: 'transparent', alignItems: 'center', justifyContent: 'center' },
  tabLeft: { borderRightWidth: 0.5, borderRightColor: '#888888' },
  tabRight: { borderLeftWidth: 0.5, borderLeftColor: '#888888' },
  activeTab: { backgroundColor: '#000000' },
  tabText: { fontSize: 15, fontWeight: '700', color: '#000000' },
  activeTabText: { color: '#FFFFFF' },

  placesContainer: { flex: 1, backgroundColor: Colors.background },

  placesSearchRow: { paddingHorizontal: 16, paddingTop: 12, paddingBottom: 8 },
  placesSearchInputWrap: { flexDirection: 'row', alignItems: 'center', backgroundColor: Colors.surface, borderRadius: 14, paddingHorizontal: 14, paddingVertical: 12, borderWidth: 1, borderColor: Colors.border },
  placesSearchInput: { flex: 1, marginRight: 8, fontSize: 15, color: Colors.text },

  placesAddButton: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', marginHorizontal: 16, marginBottom: 12, paddingVertical: 14, borderRadius: 14, backgroundColor: Colors.surface, borderWidth: 1.5, borderColor: Colors.primary, gap: 8 },
  placesAddButtonText: { fontSize: 14, fontWeight: '600' as const, color: Colors.primary },
  pickerModeBar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginHorizontal: 16, marginBottom: 12, paddingVertical: 12, paddingHorizontal: 14, borderRadius: 14, backgroundColor: Colors.surface, borderWidth: 1.5, borderColor: Colors.primary, gap: 8 },
  pickerModeText: { fontSize: 12, fontWeight: '600' as const, color: Colors.primary, flex: 1, flexShrink: 1 },
  pickerModeCancelBtn: { paddingVertical: 8, paddingHorizontal: 12, borderRadius: 10, backgroundColor: Colors.background, borderWidth: 1, borderColor: Colors.border },
  pickerModeCancelText: { fontSize: 13, fontWeight: '600' as const, color: Colors.textLight },
  pickerModeDoneBtn: { paddingVertical: 8, paddingHorizontal: 14, borderRadius: 10, backgroundColor: Colors.primary },
  pickerModeDoneText: { fontSize: 13, fontWeight: '700' as const, color: '#FFFFFF' },
  placeCardInPicker: { borderColor: Colors.primary, borderWidth: 2, backgroundColor: '#2A1A12' },

  placesLoading: { flex: 1, justifyContent: 'center', alignItems: 'center', paddingBottom: 60 },
  placesLoadingText: { fontSize: 14, color: Colors.textLight, marginTop: 12 },

  placesList: { paddingHorizontal: 16, paddingBottom: 24 },

  placesEmpty: { flex: 1, justifyContent: 'center', alignItems: 'center', paddingHorizontal: 32, paddingBottom: 80 },
  placesEmptyTitle: { fontSize: 20, fontWeight: '800', color: Colors.text, marginTop: 16, textAlign: 'center' },
  placesEmptyText: { fontSize: 16, fontWeight: '600', color: Colors.textLight, marginTop: 12 },
  placesEmptySubtext: { fontSize: 14, color: Colors.textLight, marginTop: 6, textAlign: 'center' },
  placesNoticeText: { fontSize: 13, color: Colors.textLight, textAlign: 'center', marginBottom: 10 },

  placeCard: { backgroundColor: Colors.surface, borderRadius: 16, padding: 16, marginBottom: 10, borderWidth: 1, borderColor: Colors.border },
  placeCardHeader: { flexDirection: 'row', alignItems: 'center' },
  placeCardEmoji: { fontSize: 28, marginRight: 12 },
  placeCardInfo: { flex: 1 },
  placeCardName: { fontSize: 16, fontWeight: '700', color: Colors.text, marginBottom: 2 },
  placeCardLocationRow: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  placeCardLocationText: { fontSize: 12, color: Colors.textLight, flex: 1 },
  placeCardRating: { backgroundColor: Colors.primary, borderRadius: 8, paddingHorizontal: 8, paddingVertical: 3, marginLeft: 8 },
  placeCardRatingText: { color: '#FFFFFF', fontSize: 12, fontWeight: '700' },
  placeCardDescription: { fontSize: 13, color: Colors.textLight, marginTop: 10, lineHeight: 18 },
  placeCardBottom: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 10 },
  placeCardTags: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  placeCardPrice: { fontSize: 14, fontWeight: '700', color: Colors.primary },
  placeCardTag: { backgroundColor: '#2A2A2A', borderRadius: 6, paddingHorizontal: 8, paddingVertical: 3 },
  placeCardTagText: { fontSize: 11, fontWeight: '600', color: Colors.textLight, textTransform: 'capitalize' as const },
  placeCardActions: { flexDirection: 'row', alignItems: 'center', gap: 12 },

  detailOverlay: { position: 'absolute' as const, top: 0, left: 0, right: 0, bottom: 0, zIndex: 200, justifyContent: 'flex-end' },
  detailBackdrop: { position: 'absolute' as const, top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.6)' },
  detailSheet: { backgroundColor: Colors.surface, borderTopLeftRadius: 24, borderTopRightRadius: 24, maxHeight: '85%', paddingBottom: 24 },
  detailClose: { position: 'absolute' as const, top: 16, right: 16, zIndex: 10, backgroundColor: '#2A2A2A', borderRadius: 20, padding: 6 },
  detailBody: { paddingHorizontal: 24, paddingTop: 24 },
  detailEmoji: { fontSize: 44, textAlign: 'center', marginBottom: 10 },
  detailName: { fontSize: 22, fontWeight: '800', color: Colors.text, textAlign: 'center', marginBottom: 4 },
  detailCityCountryRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 4, marginBottom: 2 },
  detailCityCountryText: { fontSize: 14, fontWeight: '600', color: Colors.text },
  detailAddress: { fontSize: 12, color: Colors.textLight, textAlign: 'center', lineHeight: 17, fontStyle: 'italic' as const, marginBottom: 4 },
  detailArea: { fontSize: 14, fontWeight: '600', color: Colors.primary, textAlign: 'center', marginBottom: 4 },
  detailAddressHint: { fontSize: 13, color: '#888888', textAlign: 'center', marginBottom: 8 },
  detailMeta: { flexDirection: 'row', justifyContent: 'center', alignItems: 'center', gap: 12, marginTop: 10, marginBottom: 16 },
  detailRating: { fontSize: 16, fontWeight: '700', color: Colors.primary },
  detailPrice: { fontSize: 16, fontWeight: '700', color: Colors.textLight },
  detailDescription: { fontSize: 14, color: Colors.textLight, lineHeight: 21, textAlign: 'center', marginBottom: 16 },
  detailTags: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 8, marginBottom: 8 },
  detailTag: { backgroundColor: '#2A2A2A', borderRadius: 8, paddingHorizontal: 10, paddingVertical: 5 },
  detailTagText: { fontSize: 12, fontWeight: '600', color: Colors.textLight, textTransform: 'capitalize' as const },
  detailActions: { flexDirection: 'row', paddingHorizontal: 24, paddingTop: 16, gap: 10 },
  detailMapsButton: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', backgroundColor: '#2A2A2A', borderRadius: 14, paddingVertical: 14, gap: 8, borderWidth: 1, borderColor: Colors.primary },
  detailMapsButtonText: { fontSize: 15, fontWeight: '700', color: Colors.primary },
  detailFavButton: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center', backgroundColor: '#2A2A2A', borderRadius: 14, borderWidth: 1, borderColor: '#FF2D55' },
  detailFavButtonActive: { backgroundColor: '#3D1A22' },
  detailInviteButton: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', backgroundColor: Colors.primary, borderRadius: 14, paddingVertical: 14, gap: 8 },
  detailInviteButtonText: { fontSize: 15, fontWeight: '700', color: '#FFFFFF' },
  modalOverlay: { position: 'absolute' as const, top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0, 0, 0, 0.5)', justifyContent: 'flex-end', zIndex: 100 },
  modalContent: { backgroundColor: '#FFFFFF', borderTopLeftRadius: 24, borderTopRightRadius: 24, maxHeight: '85%' },
  modalHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: 20, paddingTop: 24, paddingBottom: 16, borderBottomWidth: 1, borderBottomColor: '#E0E0E0' },
  modalTitle: { fontSize: 24, fontWeight: '700', color: '#000000' },
  closeButton: { padding: 4 },
  modalBody: { paddingHorizontal: 20, paddingVertical: 20 },
  filterSection: { marginBottom: 28 },
  filterLabel: { fontSize: 18, fontWeight: '600', color: '#000000', marginBottom: 12 },
  ageInputs: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  ageInput: { flex: 1 },
  ageInputLabel: { fontSize: 14, color: '#666666', marginBottom: 8 },
  ageInputField: { borderWidth: 1, borderColor: '#888888', borderRadius: 12, paddingVertical: 12, paddingHorizontal: 16, fontSize: 16, color: '#000000' },
  ageRangeSeparator: { fontSize: 20, fontWeight: '600', color: '#000000', marginHorizontal: 16, marginTop: 20 },
  distanceInput: { borderWidth: 1, borderColor: '#888888', borderRadius: 12, paddingVertical: 12, paddingHorizontal: 16, fontSize: 16, color: '#000000' },
  dropdownButton: { borderWidth: 1, borderColor: '#888888', borderRadius: 12, paddingVertical: 14, paddingHorizontal: 16, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', backgroundColor: '#FFFFFF' },
  dropdownButtonText: { fontSize: 16, color: '#000000', fontWeight: '500' },
  dropdownPlaceholder: { color: '#999999' },
  checkboxGroup: { gap: 12 },
  checkbox: { flexDirection: 'row', alignItems: 'center', paddingVertical: 8 },
  checkboxBox: { width: 24, height: 24, borderWidth: 2, borderColor: '#888888', borderRadius: 6, marginRight: 12, justifyContent: 'center', alignItems: 'center' },
  checkboxBoxActive: { backgroundColor: '#000000', borderColor: '#000000' },
  checkboxCheck: { width: 12, height: 12, backgroundColor: '#FFFFFF', borderRadius: 2 },
  checkboxLabel: { fontSize: 16, color: '#000000' },
  modalFooter: { flexDirection: 'row', paddingHorizontal: 20, paddingVertical: 16, gap: 12, borderTopWidth: 1, borderTopColor: '#E0E0E0' },
  clearButton: { flex: 1, paddingVertical: 14, borderRadius: 12, backgroundColor: '#F5F5F5', alignItems: 'center' },
  clearButtonText: { fontSize: 16, fontWeight: '600', color: '#000000' },
  applyButton: { flex: 1, paddingVertical: 14, borderRadius: 12, backgroundColor: '#000000', alignItems: 'center' },
  applyButtonText: { fontSize: 16, fontWeight: '600', color: '#FFFFFF' },
  countryPickerOverlay: { position: 'absolute' as const, top: 0, left: 0, right: 0, bottom: 0, backgroundColor: '#FFFFFF', zIndex: 200, borderTopLeftRadius: 24, borderTopRightRadius: 24 },
  countryPickerHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: 20, paddingTop: 20, paddingBottom: 12, borderBottomWidth: 1, borderBottomColor: '#E0E0E0' },
  countryPickerTitle: { fontSize: 20, fontWeight: '700', color: '#000000' },
  countryScrollList: { flex: 1, paddingHorizontal: 12 },
  countryOption: { paddingVertical: 14, paddingHorizontal: 12, borderRadius: 10, marginVertical: 2 },
  countryOptionActive: { backgroundColor: '#000000' },
  countryOptionText: { fontSize: 16, color: '#000000' },
  countryOptionTextActive: { color: '#FFFFFF' },

  balanceOverlay: { position: 'absolute' as const, top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.6)', zIndex: 300, justifyContent: 'flex-end' },
  balanceSheet: { backgroundColor: '#FFFFFF', borderTopLeftRadius: 24, borderTopRightRadius: 24, maxHeight: '90%', paddingBottom: 36 },
  balanceHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: 20, paddingTop: 24, paddingBottom: 16, borderBottomWidth: 1, borderBottomColor: '#E8E8E8' },
  balanceTitle: { fontSize: 22, fontWeight: '800', color: '#000000' },
  balanceClose: { padding: 4 },
  balanceBody: { paddingHorizontal: 20, paddingTop: 16 },
  balanceSubtitle: { fontSize: 13, color: '#666666', marginBottom: 16, lineHeight: 20 },
  balanceSectionLabel: { fontSize: 17, fontWeight: '700', color: '#000000', marginBottom: 12, marginTop: 8 },
  balanceGroupCard: { backgroundColor: '#F9F9F9', borderRadius: 14, padding: 16, marginBottom: 12, borderWidth: 1, borderColor: '#E8E8E8' },
  balanceGroupName: { fontSize: 16, fontWeight: '700', color: '#000000', marginBottom: 4 },
  balanceGroupMeta: { fontSize: 13, color: '#888888', marginBottom: 12 },
  balanceEventRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', paddingVertical: 10, borderTopWidth: 1, borderTopColor: '#E8E8E8' },
  balanceEventLeft: { flex: 1, marginRight: 12 },
  balanceEventName: { fontSize: 14, fontWeight: '600', color: '#000000', marginBottom: 2 },
  balanceEventAttendees: { fontSize: 12, color: '#888888' },
  balanceEventRight: { alignItems: 'flex-end' },
  balanceEventTotal: { fontSize: 14, fontWeight: '700', color: '#000000', marginBottom: 2 },
  balanceEventSplit: { fontSize: 11, color: '#888888', textAlign: 'right', lineHeight: 16 },
  balanceEventEarnings: { fontSize: 14, fontWeight: '700', color: '#22C55E', marginTop: 2 },
  balanceSummaryRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 14, paddingHorizontal: 16, marginTop: 8, backgroundColor: '#000000', borderRadius: 12 },
  balanceSummaryLabel: { fontSize: 16, fontWeight: '700', color: '#FFFFFF' },
  balanceSummaryAmount: { fontSize: 20, fontWeight: '800', color: '#22C55E' },
  balanceEmpty: { paddingVertical: 24, alignItems: 'center' },
  balanceEmptyText: { fontSize: 14, color: '#999999', textAlign: 'center', lineHeight: 20 },
  balanceLegend: { flexDirection: 'row', flexWrap: 'wrap', gap: 12, marginBottom: 16, paddingVertical: 10, paddingHorizontal: 14, backgroundColor: '#F5F5F5', borderRadius: 10 },
  balanceLegendItem: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  balanceLegendDot: { width: 8, height: 8, borderRadius: 4 },
  balanceLegendText: { fontSize: 12, color: '#666666', fontWeight: '500' },

});
