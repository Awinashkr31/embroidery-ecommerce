import React, { createContext, useContext, useState, useEffect, useRef } from 'react';
import { supabase } from '../../config/supabase';
import { useAuth } from './AuthContext';
import { useToast } from './ToastContext';
import { useSettings } from './SettingsContext';
import { 
  FREE_SHIPPING_THRESHOLD, 
  SHIPPING_CHARGE_BELOW_THRESHOLD, 
  MINIMUM_ORDER_VALUE 
} from '../constants/shippingConfig';

const CartContext = createContext();

// eslint-disable-next-line react-refresh/only-export-components
export const useCart = () => useContext(CartContext);

export const CartProvider = ({ children }) => {
  const { currentUser, loading } = useAuth();
  const { addToast } = useToast();
  const { settings } = useSettings();

  // Loading state for cart
  const [isFetchingCart, setIsFetchingCart] = useState(true);

  // Global Gift Packaging State
  const [isGiftWrapped, setIsGiftWrapped] = useState(() => {
    try {
      return localStorage.getItem('isGiftWrapped') === 'true';
    } catch {
      return false;
    }
  });

  const [giftNote, setGiftNote] = useState(() => {
    try {
      return localStorage.getItem('giftNote') || '';
    } catch {
      return '';
    }
  });

  useEffect(() => {
    try {
      localStorage.setItem('isGiftWrapped', isGiftWrapped);
    } catch {}
  }, [isGiftWrapped]);

  useEffect(() => {
    try {
      localStorage.setItem('giftNote', giftNote);
    } catch {}
  }, [giftNote]);


  // Initialize cart from local storage for initial render
  const [cart, setCart] = useState(() => {
    try {
      const localCart = localStorage.getItem('cart');
      const parsed = localCart ? JSON.parse(localCart) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch (error) {
      console.error('Error parsing cart from localStorage:', error);
      return [];
    }
  });

  // Fetch cart when user logs in
  useEffect(() => {
    let mounted = true;

    const fetchRemoteCart = async (isBackground = false) => {
        if (!(currentUser?.uid || currentUser?.id)) {
             if (!isBackground) setIsFetchingCart(false);
             return;
        }
        
        if (!isBackground) setIsFetchingCart(true);
        try {

            // Check for local items to merge
            const localCartStr = localStorage.getItem('cart');
            let failedItems = [];

            if (localCartStr) {
                const localCart = JSON.parse(localCartStr);
                const itemsToSync = localCart.filter(item => !item.isSynced && !item.cartItemId);

                if (itemsToSync.length > 0) {
                    try {
                        // Batch upsert: single query instead of N×2 sequential queries
                        const upsertRows = itemsToSync.map(item => ({
                            user_id: (currentUser.uid || currentUser.id),
                            product_id: item.id,
                            quantity: item.quantity,
                            selected_size: item.selectedSize || null,
                            selected_color: item.selectedColor || null,
                            variant_id: item.variantId || null
                        }));

                        const { error: upsertError } = await supabase
                            .from('cart_items')
                            .upsert(upsertRows, {
                                onConflict: 'user_id,product_id,selected_size,selected_color,variant_id',
                                ignoreDuplicates: true
                            });

                        if (upsertError) {
                            console.error('Cart batch sync error:', upsertError);
                            failedItems = itemsToSync;
                        }
                    } catch (err) {
                        console.error('Cart merge batch failed:', err);
                        failedItems = itemsToSync;
                    }
                }
            }

            const { data, error } = await supabase
                .from('cart_items')
                .select('*, products(id, name, price, original_price, images, stock_quantity, variants, clothing_information, category)')
                .eq('user_id', (currentUser.uid || currentUser.id));

            if (error) throw error;



            if (mounted) {
                // 1. Process Remote Items
                const mappedCart = (data || []).map(item => {
                    const p = item.products;
                    
                    // Safety check: if product was deleted or FK broken
                    if (!p) {
                        console.warn('Cart item found with missing product data:', item);
                        return null;
                    }

                    // Calculate Variant Price & Image
                    let finalPrice = p.price;
                    let displayImage = p.images && p.images.length > 0 ? p.images[0] : p.image;

                    // 1. Check for new "Variants" (Color-based)
                    if (item.variant_id && p.variants && Array.isArray(p.variants)) {
                         const variant = p.variants.find(v => v.id === item.variant_id);
                         if (variant) {
                             if (variant.price) finalPrice = Number(variant.price);
                             if (variant.images && variant.images.length > 0) displayImage = variant.images[0];
                         }
                    } 
                    // 2. Fallback to old "Clothing Information" variants if applicable
                    else if (p.clothingInformation?.variantStock && item.selected_size && item.selected_color) {
                        const key = `${item.selected_color}-${item.selected_size}`;
                        const variant = p.clothingInformation.variantStock[key];
                        if (variant && variant.price) {
                            finalPrice = Number(variant.price);
                        }
                    }

                    return {
                        ...p,
                        originalPrice: p.original_price,
                        image: displayImage, // Ensure image is set
                        price: finalPrice, // Override base price
                        quantity: item.quantity,
                        selectedSize: item.selected_size,
                        selectedColor: item.selected_color,
                        variantId: item.variant_id, // New Field
                        cartItemId: item.id,
                        isSynced: true // Mark as synced since it came from DB
                    };
                }).filter(Boolean); // Filter out nulls
                
                // 2. Merge with Failed Items (Deduplicate if necessary, though failed items shouldn't be in DB)
                // We prefer DB items, but if an item failed to sync, it's NOT in DB, so we add it.
                // However, check for ID overlap just in case.
                
                const finalCart = [...mappedCart];
                failedItems.forEach(localItem => {
                    const exists = finalCart.find(r => 
                        r.id === localItem.id && 
                        r.selectedSize === localItem.selectedSize && 
                        r.selectedColor === localItem.selectedColor
                    );
                    if (!exists) {
                        finalCart.push(localItem);
                    }
                });

                if (failedItems.length > 0 && data?.length === 0) {
                     addToast("Sync issue: Showing local cart items.", "info");
                }

                setCart(prevCart => {
                    const finalWithGift = finalCart.map(newItem => {
                        const existingLocalItem = prevCart.find(localItem => 
                            localItem.id === newItem.id && 
                            localItem.selectedSize === newItem.selectedSize && 
                            localItem.selectedColor === newItem.selectedColor &&
                            (localItem.variantId || null) === (newItem.variantId || null)
                        );
                        if (existingLocalItem && existingLocalItem.giftPackaging) {
                            return {
                                ...newItem,
                                giftPackaging: existingLocalItem.giftPackaging,
                                giftNote: existingLocalItem.giftNote
                            };
                        }
                        return newItem;
                    });
                    return Array.isArray(finalWithGift) ? finalWithGift : [];
                });
            }
        } catch (error) {
            console.error('Error fetching remote cart:', error);
            // On critical error, fallback to local cart if meaningful? 
            // Current logic already handles mixed state via failedItems if merge ran.
        } finally {
            if (mounted && !isBackground) setIsFetchingCart(false);
        }
    };

    // Auto-Sync on Network Reconnect
    const handleOnline = () => {
        if (currentUser) fetchRemoteCart(true);
    };
    window.addEventListener('online', handleOnline);

    if (currentUser) {
        fetchRemoteCart();
    } else {
        // Fetch fresh product details for guest cart to ensure prices are updated
        const fetchGuestCart = async () => {
            try {
                const localCartStr = localStorage.getItem('cart');
                if (!localCartStr) {
                    setIsFetchingCart(false);
                    return;
                }
                const localCart = JSON.parse(localCartStr);
                if (!Array.isArray(localCart) || localCart.length === 0) {
                    setIsFetchingCart(false);
                    return;
                }

                const productIds = localCart.map(item => item.id);
                if (productIds.length === 0) {
                    setIsFetchingCart(false);
                    return;
                }

                const { data, error } = await supabase
                    .from('products')
                    .select('id, name, price, original_price, images, stock_quantity, variants, clothing_information, category')
                    .in('id', productIds)
                    .eq('active', true);

                if (error) throw error;

                const freshCart = localCart.map(item => {
                    const p = data.find(prod => prod.id === item.id);
                    if (!p) return null; // product inactive or deleted

                    let finalPrice = p.price;
                    let displayImage = p.images && p.images.length > 0 ? p.images[0] : p.image;

                    if (item.variantId && p.variants && Array.isArray(p.variants)) {
                         const variant = p.variants.find(v => v.id === item.variantId);
                         if (variant) {
                             if (variant.price) finalPrice = Number(variant.price);
                             if (variant.images && variant.images.length > 0) displayImage = variant.images[0];
                         }
                    } 
                    else if (p.clothing_information?.variantStock && item.selectedSize && item.selectedColor) {
                        const key = `${item.selectedColor}-${item.selectedSize}`;
                        const variant = p.clothing_information.variantStock[key];
                        if (variant && variant.price) {
                            finalPrice = Number(variant.price);
                        }
                    }

                    return {
                        ...item,
                        ...p,
                        image: displayImage,
                        price: finalPrice,
                        originalPrice: p.original_price,
                        id: item.id,
                        quantity: item.quantity,
                        selectedSize: item.selectedSize,
                        selectedColor: item.selectedColor,
                        variantId: item.variantId,
                        giftPackaging: item.giftPackaging,
                        giftNote: item.giftNote,
                    };
                }).filter(Boolean);

                if (mounted) setCart(freshCart);
            } catch (e) {
                console.error("Error refreshing guest cart:", e);
                try {
                    const localCart = localStorage.getItem('cart');
                    if (localCart && mounted) setCart(JSON.parse(localCart));
                } catch (err) {}
            } finally {
                if (mounted) setIsFetchingCart(false);
            }
        };
        fetchGuestCart();
    }

    return () => { 
        mounted = false; 
        window.removeEventListener('online', handleOnline);
    };
  }, [currentUser, loading, addToast]);

  // Sync to local storage whenever cart changes (Persistence Layer)
  useEffect(() => {
    // We always persist the cart to local storage as a backup/cache
    // This handles both guest users and logged-in users (offline support)
    localStorage.setItem('cart', JSON.stringify(cart));
  }, [cart]);

  const addToCart = async (product) => {
    // Normalize properties to ensure consistency (Wishlist items might have undefined)
    const normalizedSize = product.selectedSize || null;
    const normalizedColor = product.selectedColor || null;
    let normalizedImage = product.images && product.images.length > 0 ? product.images[0] : product.image;

    if (product.variantId && product.variants) {
         const variant = product.variants.find(v => v.id === product.variantId);
         if (variant && variant.images && variant.images.length > 0) {
             normalizedImage = variant.images[0];
         }
    }

    // Check Stock
    // UNIQUE IDENTIFIER: Product ID + Variant ID + Selected Size + Selected Color
    const currentItem = cart.find(item => 
        item.id === product.id && 
        (item.variantId || null) === (product.variantId || null) &&
        (item.selectedSize || null) === normalizedSize &&
        (item.selectedColor || null) === normalizedColor
    );
    const currentQty = currentItem ? currentItem.quantity : 0;
    
    let availableStock = 100;
    
    // prioritzation: 1. Variant Stock, 2. Clothing Size Stock, 3. General Stock
    if (product.variantId && product.variants) {
         const variant = product.variants.find(v => v.id === product.variantId);
         if (variant && variant.stock !== undefined) availableStock = parseInt(variant.stock);
    } else if (product?.clothingInformation?.sizes && normalizedSize) {
        availableStock = product.clothingInformation.sizes[normalizedSize] || 0;
    } else if (product) {
         availableStock = product.stock !== undefined ? product.stock : (product.stock_quantity !== undefined ? product.stock_quantity : 100);
    }

    const addQty = Math.max(1, Number(product.quantity) || 1);

    if (currentQty + addQty > availableStock) {
        addToast(`Cannot add more. Only ${availableStock} items in stock.`, 'error');
        return false;
    }

    // Optimistic Update
    setCart(prevCart => {
      const existingItem = prevCart.find(item => 
          item.id === product.id && 
          (item.variantId || null) === (product.variantId || null) &&
          (item.selectedSize || null) === normalizedSize &&
          (item.selectedColor || null) === normalizedColor
      );
      if (existingItem) {
        return prevCart.map(item =>
          (item.id === product.id && (item.variantId || null) === (product.variantId || null) && (item.selectedSize || null) === normalizedSize && (item.selectedColor || null) === normalizedColor)
            ? { ...item, quantity: item.quantity + addQty }
            : item
        );
      }
      return [...prevCart, { 
          ...product, 
          image: normalizedImage, // Ensure image is set correctly
          selectedSize: normalizedSize,
          selectedColor: normalizedColor,
          variantId: product.variantId || null,
          quantity: addQty,
          isSynced: false // Default to false until DB confirms
      }];
    });

    // DB Sync
    if ((currentUser?.uid || currentUser?.id)) {
        try {
            // Atomic Upsert using RPC to prevent race conditions
            const { error } = await supabase.rpc('upsert_cart_item', {
                 p_user_id: (currentUser.uid || currentUser.id),
                 p_product_id: product.id,
                 p_quantity: addQty,
                 p_selected_size: normalizedSize,
                 p_selected_color: normalizedColor,
                 p_variant_id: product.variantId || null
            });
            
            if (error) throw error;

            // Sync Successful: Mark local item as synced
            setCart(prev => prev.map(item => 
                (item.id === product.id && 
                (item.variantId || null) === (product.variantId || null) &&
                (item.selectedSize || null) === normalizedSize &&
                (item.selectedColor || null) === normalizedColor)
                ? { ...item, isSynced: true }
                : item
            ));
        } catch (error) {
            console.error("Error syncing cart add:", error);
            addToast("Saved locally (Sync pending)", "info");
        }
    }
    return true;
  };

  const removeFromCart = async (productId, selectedSize = null, selectedColor = null, variantId = null) => {
    // Normalize arguments
    const targetSize = selectedSize || null;
    const targetColor = selectedColor || null;
    const targetVariantId = variantId || null;

    let updatedCart = [];
    setCart(prevCart => {
        updatedCart = prevCart.filter(item => {
            const isMatch = item.id === productId && 
                            (item.selectedSize || null) === targetSize && 
                            (item.selectedColor || null) === targetColor &&
                            (item.variantId || null) === targetVariantId;
            return !isMatch;
        });
        return updatedCart;
    });
    
    if ((currentUser?.uid || currentUser?.id)) {
        try {
            let query = supabase
                .from('cart_items')
                .delete()
                .eq('user_id', (currentUser.uid || currentUser.id))
                .eq('product_id', productId);
            
            if (targetSize) {
                query = query.eq('selected_size', targetSize);
            } else {
                query = query.is('selected_size', null);
            }
            
            if (targetColor) {
                query = query.eq('selected_color', targetColor);
            } else {
                query = query.is('selected_color', null);
            }

            if (targetVariantId) {
                query = query.eq('variant_id', targetVariantId);
            } else {
                query = query.is('variant_id', null);
            }
            
            await query;
        } catch (error) {
            console.error("Error removing from cart DB:", error);
            addToast("Removed locally (Sync pending)", "info");
        }
    }
  };

  const updateQuantity = async (productId, quantity, selectedSize = null, selectedColor = null, variantId = null) => {
    if (quantity < 1) {
      removeFromCart(productId, selectedSize, selectedColor, variantId);
      return;
    }

    // Check Stock for increase
    const item = cart.find(i => i.id === productId && i.selectedSize === selectedSize && i.selectedColor === selectedColor && (i.variantId || null) === (variantId || null));
    
    if (item && quantity > item.quantity) { 
        let availableStock = 100;
        
        if (item.variantId && item.variants) {
             const variant = item.variants.find(v => v.id === item.variantId);
             if (variant && variant.stock !== undefined) availableStock = Number(variant.stock);
        } else if (item.clothingInformation?.sizes && item.selectedSize) {
             availableStock = item.clothingInformation.sizes[item.selectedSize] || 0;
        } else {
             availableStock = item.stock !== undefined ? Number(item.stock) : (item.stock_quantity !== undefined ? Number(item.stock_quantity) : 100);
        }
        
        if (quantity > availableStock) {
            addToast(`Cannot add more. Only ${availableStock} items in stock.`, 'error');
            return;
        }
    }
    
    let updatedCart = [];
    setCart(prevCart => {
      updatedCart = prevCart.map(item =>
        (item.id === productId && item.selectedSize === selectedSize && item.selectedColor === selectedColor && (item.variantId || null) === (variantId || null))
          ? { ...item, quantity: Number(quantity), isSynced: false } // Mark optimistic update as unsynced
          : item
      );
      return updatedCart;
    });

    if ((currentUser?.uid || currentUser?.id)) {
        try {
            let query = supabase
                .from('cart_items')
                .update({ quantity: Number(quantity) })
                .eq('user_id', (currentUser.uid || currentUser.id))
                .eq('product_id', productId);
            
            if (selectedSize) {
                query = query.eq('selected_size', selectedSize);
            } else {
                query = query.is('selected_size', null);
            }

            if (selectedColor) {
                query = query.eq('selected_color', selectedColor);
            } else {
                query = query.is('selected_color', null);
            }

            if (variantId) {
                query = query.eq('variant_id', variantId);
            } else {
                query = query.is('variant_id', null);
            }

            const { error } = await query;
            if (error) throw error;
            
             // Sync Successful: Mark local item as synced
             setCart(prev => prev.map(item => 
                (item.id === productId && item.selectedSize === selectedSize && item.selectedColor === selectedColor && (item.variantId || null) === (variantId || null))
                ? { ...item, isSynced: true }
                : item
            ));
        } catch (error) {
             console.error("Error updating cart quantity:", error);
             addToast("Updated locally (Sync pending)", "info");
        }
    }
  };

  const clearCart = async () => {
    setCart([]);
    if ((currentUser?.uid || currentUser?.id)) {
        await supabase.from('cart_items').delete().eq('user_id', (currentUser.uid || currentUser.id));
    }
  };

  const removeGiftWrap = (productId, selectedSize = null, selectedColor = null, variantId = null) => {
    setCart(prevCart => prevCart.map(item => 
      (item.id === productId && (item.selectedSize || null) === selectedSize && (item.selectedColor || null) === selectedColor && (item.variantId || null) === variantId)
        ? { ...item, giftPackaging: false, giftNote: null }
        : item
    ));
  };

  // Order Management
  const placeOrder = async (userDetails = {}, paymentOverrides = {}) => {
    // Basic validation
    if (!Array.isArray(cart) || cart.length === 0) throw new Error("Cart is empty");

    const codCharge = Number(userDetails.codCharge) || 0;
    const finalTotal = userDetails.paymentMethod === 'cod' ? (cartTotal + codCharge) : cartTotal;
    const rawUserId = userDetails.userId || null;
    const isUuid = typeof rawUserId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawUserId);

    const orderItems = isGiftWrapped ? [
      ...cart,
      {
        id: 'gift-packaging',
        name: 'Premium Gift Packaging',
        price: giftWrapTotal,
        quantity: 1,
        isVirtual: true,
        giftNote: giftNote,
        image: 'https://cdn-icons-png.flaticon.com/512/3037/3037150.png'
      }
    ] : cart;

    const shippingAddress = {
      address: userDetails.address,
      city: userDetails.city,
      state: userDetails.state,
      zipCode: userDetails.zipCode
    };

    const orderPayload = {
      customer_name: `${userDetails.firstName || ''} ${userDetails.lastName || ''}`.trim() || 'Customer',
      customer_email: userDetails.email || '',
      customer_phone: userDetails.phone || '',
      shipping_address: shippingAddress,
      items: orderItems,
      subtotal: subtotal,
      shipping_cost: shippingCharge,
      cod_charge: codCharge,
      discount: discountAmount,
      total: finalTotal,
      status: 'pending',
      payment_method: userDetails.paymentMethod,
      payment_status: paymentOverrides.status || 'pending',
      payment_id: paymentOverrides.paymentId || null,
      coupon_code: appliedCoupon?.code || null,
      user_id: isUuid ? rawUserId : null,
      firebase_uid: !isUuid ? rawUserId : null
    };

    try {
      // 1. Primary path: SECURITY DEFINER RPC (works reliably for Guest & Firebase users and generates 5-digit ID)
      const { data: rpcOrder, error: rpcError } = await supabase.rpc('place_order', {
        order_data: orderPayload
      });

      if (!rpcError && rpcOrder?.id) {
        clearCart();
        return rpcOrder.id;
      }

      if (rpcError) {
        console.warn('place_order RPC failed, falling back to direct table insert:', rpcError.message);
      }

      // 2. Fallback path: Direct insert with generated 5-digit/UUID ID (omitting firebase_uid if column not yet migrated)
      const fallbackId = String(Math.floor(10000 + Math.random() * 90000));
      const { firebase_uid: _omitFbUid, ...directOrder } = {
        ...orderPayload,
        id: fallbackId
      };

      const { error: insertError } = await supabase
        .from('orders')
        .insert(directOrder);

      if (insertError) throw insertError;

      clearCart();
      return fallbackId;
    } catch (error) {
      console.error('Error placing order:', error);
      throw error;
    }
  };


  // Coupon Management - Supabase Integration
  const [coupons, setCoupons] = useState([]);
  const hasFetchedCoupons = useRef(false);

  const fetchCoupons = async () => {
      if (hasFetchedCoupons.current) return;
      hasFetchedCoupons.current = true;
      try {
          const { data, error } = await supabase
              .from('coupons')
              .select('id, code, discount, type, min_order, max_discount, usage_limit, per_user_limit, included_categories, expiry')
              .order('created_at', { ascending: false });

          if (error) throw error;

          if (data) {
              // Map DB snake_case to App camelCase
              const mappedCoupons = data.map(c => ({
                  id: c.id,
                  code: c.code,
                  type: c.type,
                  discount: Number(c.discount),
                  minOrder: Number(c.min_order),
                  maxDiscount: Number(c.max_discount),
                  startDate: c.start_date,
                  expiry: c.expiry,
                  usageLimit: c.usage_limit,
                  perUserLimit: c.per_user_limit,
                  includedCategories: c.included_categories
              }));
              setCoupons(mappedCoupons);

          }
      } catch (error) {
          console.error("Error fetching coupons:", error);
      }
  };

  // Coupons are deferred — NOT fetched on mount (only when needed at cart/checkout)

  const addCoupon = async (couponData) => {
    try {
        // Map App camelCase to DB snake_case
        const dbCoupon = {
            code: couponData.code,
            type: couponData.type,
            discount: couponData.discount,
            min_order: couponData.minOrder,
            max_discount: couponData.maxDiscount,
            start_date: couponData.startDate,
            expiry: couponData.expiry,
            usage_limit: couponData.usageLimit,
            per_user_limit: couponData.perUserLimit,
            included_categories: couponData.includedCategories
        };

        const { data, error } = await supabase
            .from('coupons')
            .insert([dbCoupon])
            .select()
            .single();

        if (error) throw error;

        // Optimistic update using returned data mapped back
        const newCoupon = {
            id: data.id,
            code: data.code,
            type: data.type,
            discount: Number(data.discount),
            minOrder: Number(data.min_order),
            maxDiscount: Number(data.max_discount),
            startDate: data.start_date,
            expiry: data.expiry,
            usageLimit: data.usage_limit,
            perUserLimit: data.per_user_limit,
            includedCategories: data.included_categories
        };

        setCoupons(prev => [newCoupon, ...prev]);
        addToast("Coupon created successfully", "success");
    } catch (error) {
        console.error("Error adding coupon:", error);
        addToast("Failed to create coupon", "error");
    }
  };

  const deleteCoupon = async (id) => {
    try {
        const { error } = await supabase
            .from('coupons')
            .delete()
            .eq('id', id);

        if (error) throw error;

        setCoupons(prev => prev.filter(c => c.id !== id));
        addToast("Coupon deleted", "info");
    } catch (error) {
        console.error("Error deleting coupon:", error);
        addToast("Failed to delete coupon", "error");
    }
  };

  const [appliedCoupon, setAppliedCoupon] = useState(null);

  const applyCoupon = (code) => {
    const normalizedCode = code.trim().toUpperCase();
    


    const coupon = coupons.find(c => c.code.toUpperCase() === normalizedCode);
    
    if (!coupon) {
      throw new Error(`Invalid coupon code: "${code}"`);
    }
    
    // Validate Dates
    const now = new Date();
    const today = new Date();
    today.setHours(0, 0, 0, 0); // Start of today

    if (coupon.startDate) {
        const start = new Date(coupon.startDate);
        start.setHours(0, 0, 0, 0);
        if (start > today) {
            throw new Error(`Coupon is valid from ${start.toLocaleDateString()}`);
        }
    }
    
    if (coupon.expiry) {
        const expiry = new Date(coupon.expiry);
        expiry.setHours(23, 59, 59, 999); // End of expiry day
        if (expiry < now) {
            throw new Error(`Coupon expired on ${expiry.toLocaleDateString()}`);
        }
    }

    // Check Min Order
    const currentSubtotal = cart.reduce((total, item) => total + (item.price * item.quantity), 0);
    if (coupon.minOrder && currentSubtotal < coupon.minOrder) {
        throw new Error(`Minimum order of ₹${coupon.minOrder} required`);
    }

    // Check Category Eligibility
    if (coupon.includedCategories && coupon.includedCategories.length > 0) {
        const toSlug = (str) => (str || '').toLowerCase().trim().replace(/\s+/g, '-').replace(/^-+|-+$/g, '');
        const hasEligibleItem = cart.some(item => {
            const itemSlug = toSlug(item.category);
            return coupon.includedCategories.some(catId => toSlug(catId) === itemSlug);
        });
        if (!hasEligibleItem) {
             throw new Error(`Coupon only applicable on specific categories`);
        }
    }

    setAppliedCoupon(coupon);
    addToast("Coupon applied successfully!", "success");
  };

  const removeCoupon = () => {
    setAppliedCoupon(null);
  };

  // Address Management
  const [savedAddresses, setSavedAddresses] = useState([]);

  // Helper to map DB columns to App fields
  const mapAddressFromDB = (addr) => ({
    id: addr.id,
    userId: addr.user_id,
    firstName: addr.first_name,
    lastName: addr.last_name,
    phone: addr.phone,
    alternatePhone: addr.alternate_phone,
    houseNo: addr.house_no,
    area: addr.area,
    landmark: addr.landmark,
    addressType: addr.address_type || 'Home',
    city: addr.city,
    state: addr.state,
    zipCode: addr.zip_code,
    isDefault: addr.is_default
  });

  useEffect(() => {
    let mounted = true;
    const fetchAddresses = async () => {
      if ((currentUser?.uid || currentUser?.id)) {
        let dbAddresses = [];
        try {
          const { data, error } = await supabase
            .from('addresses')
            .select('*')
            .eq('user_id', (currentUser.uid || currentUser.id))
            .order('created_at', { ascending: false });

          if (error) {
             console.error("Supabase fetch failed:", error);
          } else if (data) {
             dbAddresses = data.map(mapAddressFromDB);
          }
        } catch (error) {
          console.error("Supabase fetch error:", error);
        }
        
        if (mounted) {
           const localData = localStorage.getItem(`addresses_${currentUser.uid || currentUser.id}`);
           if (localData) {
               const localAddresses = JSON.parse(localData);
               // Merge local and DB, avoiding duplicates. Local takes precedence since it bypasses RLS blocks.
               const merged = [...localAddresses];
               dbAddresses.forEach(dbAddr => {
                   if (!merged.find(l => l.id === dbAddr.id)) {
                       merged.push(dbAddr);
                   }
               });
               setSavedAddresses(merged);
           } else {
               setSavedAddresses(dbAddresses);
           }
        }
      } else {
        if (mounted) {
          try {
            const guestAddresses = JSON.parse(localStorage.getItem('guest_addresses') || '[]');
            setSavedAddresses(Array.isArray(guestAddresses) ? guestAddresses : []);
          } catch {
            setSavedAddresses([]);
          }
        }
      }
    };

    fetchAddresses();

    return () => {
      mounted = false;
    };
  }, [currentUser]);

  const saveAddress = async (address, userId) => {
    const effectiveUserId = userId || currentUser?.uid || currentUser?.id;
    if (effectiveUserId) {
      try {
        const dbAddress = {
            user_id: effectiveUserId,
            first_name: address.firstName,
            last_name: address.lastName,
            phone: address.phone,
            alternate_phone: address.alternatePhone,
            house_no: address.houseNo,
            area: address.area,
            landmark: address.landmark,
            address_type: address.addressType,
            city: address.city,
            state: address.state,
            zip_code: address.zipCode
        };

        const { data, error } = await supabase
          .from('addresses')
          .insert([dbAddress])
          .select()
          .single();

        if (error) {
            console.warn("Supabase insert failed, using local storage fallback:", error.message);
            throw error;
        }

        const mapped = mapAddressFromDB(data);
        setSavedAddresses(prev => [mapped, ...prev]);
        return mapped;
      } catch (error) {
        console.error('Error saving address to DB:', error);
      }
    }

    // Guest or Local storage fallback
    const newAddr = {
        id: crypto.randomUUID(),
        userId: effectiveUserId || 'guest',
        ...address
    };
    const storageKey = effectiveUserId ? `addresses_${effectiveUserId}` : 'guest_addresses';
    const prevLocal = JSON.parse(localStorage.getItem(storageKey) || '[]');
    const newLocal = [newAddr, ...prevLocal];
    localStorage.setItem(storageKey, JSON.stringify(newLocal));
    setSavedAddresses(newLocal);
    return newAddr;
  };

  const deleteAddress = async (id) => {
    // Optimistic update
    const originalAddresses = [...savedAddresses];
    setSavedAddresses(prev => prev.filter(a => a.id !== id));

    try {
      const { error } = await supabase
        .from('addresses')
        .delete()
        .eq('id', id);

      if (error) throw error;
    } catch (error) {
      console.error('Error deleting address:', error);
      setSavedAddresses(originalAddresses); // Revert
      throw error;
    }
  };

  const updateAddress = async (id, updatedData) => {
    try {
      const dbAddress = {
          first_name: updatedData.firstName,
          last_name: updatedData.lastName,
          phone: updatedData.phone,
          alternate_phone: updatedData.alternatePhone,
          house_no: updatedData.houseNo,
          area: updatedData.area,
          landmark: updatedData.landmark,
          address_type: updatedData.addressType,
          city: updatedData.city,
          state: updatedData.state,
          zip_code: updatedData.zipCode
      };

      const { data, error } = await supabase
        .from('addresses')
        .update(dbAddress)
        .eq('id', id)
        .select()
        .single();

      if (error) {
          console.warn("Supabase update failed, using local storage fallback:", error.message);
          throw error;
      }

      const mapped = mapAddressFromDB(data);
      setSavedAddresses(prev => prev.map(addr => addr.id === id ? mapped : addr));
      return mapped;
    } catch (error) {
      console.error('Error updating address in DB:', error);
      // Local storage fallback
      const userId = currentUser?.uid || currentUser?.id;
      const storageKey = userId ? `addresses_${userId}` : 'guest_addresses';
      const prevLocal = JSON.parse(localStorage.getItem(storageKey) || '[]');
      let updatedLocalAddr = null;
      const newLocal = prevLocal.map(addr => {
          if (addr.id === id) {
              updatedLocalAddr = { ...addr, ...updatedData };
              return updatedLocalAddr;
          }
          return addr;
      });
      if (updatedLocalAddr) {
          localStorage.setItem(storageKey, JSON.stringify(newLocal));
          setSavedAddresses(newLocal);
          return updatedLocalAddr;
      }
      throw new Error("Address not found in local storage");
    }
  };

  const cartCount = (cart || []).reduce((total, item) => total + (item.quantity || 0), 0);
  const subtotal = (cart || []).reduce((total, item) => total + ((item.price || 0) * (item.quantity || 0)), 0);
  let giftWrapTotal = 0;
  if (isGiftWrapped) {
      giftWrapTotal = 29;
  }
  
  const discountAmount = appliedCoupon ? (() => {
      // 1. Validate General Rules
      if (appliedCoupon.minOrder && subtotal < appliedCoupon.minOrder) return 0;
      const now = new Date();
      if (appliedCoupon.startDate && new Date(appliedCoupon.startDate) > now) return 0;
      if (new Date(appliedCoupon.expiry) < now) return 0;
      
      // 2. Identify Eligible Items & Subtotal
      let eligibleItems = cart;
      if (appliedCoupon.includedCategories && appliedCoupon.includedCategories.length > 0) {
          const toSlug = (str) => (str || '').toLowerCase().trim().replace(/\s+/g, '-').replace(/^-+|-+$/g, '');
          eligibleItems = cart.filter(item => {
              const itemSlug = toSlug(item.category);
              return appliedCoupon.includedCategories.some(catId => toSlug(catId) === itemSlug);
          });
      }
      
      const eligibleSubtotal = eligibleItems.reduce((total, item) => total + (item.price * item.quantity), 0);
      if (eligibleSubtotal === 0) return 0;

      // 3. Calculate Discount
      let discount = 0;
      if (appliedCoupon.type === 'flat') {
          discount = appliedCoupon.discount;
          // Cap at eligible subtotal (can't discount more than item value)
          if (discount > eligibleSubtotal) discount = eligibleSubtotal;
      } else {
          // Percentage
          discount = eligibleSubtotal * (appliedCoupon.discount / 100);
          
          // Cap at Max Discount (for percentage)
          if (appliedCoupon.maxDiscount && discount > appliedCoupon.maxDiscount) {
              discount = appliedCoupon.maxDiscount;
          }
      }
      
      return Math.round(discount);
  })() : 0;
  // Shipping Rules
  const MIN_ORDER_VALUE = Number(settings?.shipping_min_order_value) || MINIMUM_ORDER_VALUE;
  const FREE_DELIVERY_THRESHOLD = Number(settings?.shipping_free_delivery_threshold) || FREE_SHIPPING_THRESHOLD;
  const DELIVERY_CHARGE = Number(settings?.shipping_delivery_charge) || SHIPPING_CHARGE_BELOW_THRESHOLD;
  const COD_EXTRA_CHARGE = Number(settings?.cod_extra_charge) || 0;
  const COD_STATUS = settings?.cod_status || 'active';
  const CHATBOT_ENABLED = String(settings?.chatbot_enabled) === 'true';

  const shippingCharge = subtotal < FREE_DELIVERY_THRESHOLD ? DELIVERY_CHARGE : 0;
  const cartTotal = subtotal + giftWrapTotal - discountAmount + shippingCharge;
  const isOrderDeployable = subtotal >= MIN_ORDER_VALUE;

  return (
    <CartContext.Provider value={{
      cart,
      cartLoading: loading || isFetchingCart,
      addToCart,
      removeFromCart,
      updateQuantity,
      clearCart,
      removeGiftWrap,
      placeOrder,
      cartCount,
      cartTotal,
      isGiftWrapped,
      setIsGiftWrapped,
      giftNote,
      setGiftNote,
      coupons,
      fetchCoupons,
      addCoupon,
      deleteCoupon,
      applyCoupon,
      removeCoupon,
      appliedCoupon,
      discountAmount,
      shippingCharge,
      subtotal,
      giftWrapTotal,
      savedAddresses,
      saveAddress,
      updateAddress,
      deleteAddress,
      // Rules
      MIN_ORDER_VALUE,
      FREE_DELIVERY_THRESHOLD,
      DELIVERY_CHARGE,
      COD_EXTRA_CHARGE,
      COD_STATUS,
      CHATBOT_ENABLED,
      isOrderDeployable
    }}>
      {children}
    </CartContext.Provider>
  );
};
