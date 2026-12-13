import React, { createContext, useState, useEffect, useContext, useCallback, useMemo, useRef } from 'react';
import { supabase } from '../config/supabase';
import { useAuth } from './AuthContext';

const AdminContext = createContext();

export const useAdmin = () => {
    return useContext(AdminContext);
};

export const AdminProvider = ({ children }) => {
    const { adminUser } = useAuth();
    const [orders, setOrders] = useState([]);
    const [users, setUsers] = useState([]);
    const [loading, setLoading] = useState(true);
    const [refreshing, setRefreshing] = useState(false);
    const [totalRevenue, setTotalRevenue] = useState(0);
    const isFetchingRef = useRef(false);
    const adminUserId = adminUser?.id || null;
    
    // We only want to fetch this data if the user is an admin
    // Currently relying on the route protection, but checking currentUser is a good fallback
    
    const fetchAdminData = useCallback(async (isRefresh = false) => {
        if (!adminUserId || isFetchingRef.current) return; // Prevent concurrent fetches or fetching if logged out
        isFetchingRef.current = true;
        
        if (isRefresh) {
            setRefreshing(true);
        } else {
            setLoading(true);
        }

        try {
            // 1. Fetch orders optimized with sensible limit to prevent memory crash
            const { data: ordersData, error: ordersError } = await supabase
                .from('orders')
                .select('id, created_at, status, payment_status, payment_method, total, customer_name, customer_email, customer_phone, shipping_address, items, waybill_id, courier_name, tracking_url, expected_delivery_date, final_shipping_cost')
                .order('created_at', { ascending: false })
                .limit(200);

            if (ordersError) throw ordersError;
            
            // 2. Fetch users optimized
            const { data: usersData, error: usersError } = await supabase
                .from('users')
                .select('email, display_name, photo_url, created_at, last_login');

            if (usersError && usersError.code !== 'PGRST116') {
                 console.error("AdminContext: Error fetching users", usersError);
            }

            let allUsers = [...(usersData || [])];

            try {
                // Fetch potential users from other interactions (bookings, requests, messages)
                const [customData, msgData] = await Promise.all([
                    supabase.from('custom_requests').select('email, name, created_at').then(res => res.data || []),
                    supabase.from('messages').select('email, name, created_at').then(res => res.data || [])
                ]);

                const emailSet = new Set(allUsers.map(u => u.email?.toLowerCase().trim()));

                const processExtraUser = (u) => {
                    if (!u.email) return;
                    const email = u.email.toLowerCase().trim();
                    if (!emailSet.has(email)) {
                        emailSet.add(email);
                        allUsers.push({
                            email: email,
                            display_name: u.name || 'Guest User',
                            photo_url: null,
                            created_at: u.created_at,
                            last_login: u.created_at
                        });
                    }
                };

                customData.forEach(processExtraUser);
                msgData.forEach(processExtraUser);
            } catch (err) {
                console.error("Error fetching extra users", err);
            }

            // 3. Fetch secure revenue from RPC
            const { data: revenueData, error: revenueError } = await supabase.rpc('get_total_revenue');
            if (revenueError) {
                 console.error("AdminContext: Error fetching revenue", revenueError);
            } else {
                 setTotalRevenue(Number(revenueData) || 0);
            }

            setOrders(ordersData || []);
            setUsers(allUsers || []);
            
        } catch (error) {
            console.error('Error fetching admin data:', error);
        } finally {
            isFetchingRef.current = false;
            setLoading(false);
            setRefreshing(false);
        }
    }, [adminUserId]); // Depend on stable user ID only

    useEffect(() => {
        if (!adminUserId) return;

        fetchAdminData(false);

        // Real-time subscription so new incoming orders appear immediately on Dashboard & Orders
        const channel = supabase
            .channel('admin-orders-realtime')
            .on(
                'postgres_changes',
                { event: '*', schema: 'public', table: 'orders' },
                () => {
                    fetchAdminData(true);
                }
            )
            .subscribe();

        // Also refresh quietly when admin tab regains focus
        const handleVisibility = () => {
            if (document.visibilityState === 'visible') {
                fetchAdminData(true);
            }
        };
        document.addEventListener('visibilitychange', handleVisibility);

        return () => {
            supabase.removeChannel(channel);
            document.removeEventListener('visibilitychange', handleVisibility);
        };
    }, [adminUserId, fetchAdminData]);

    const refreshData = useCallback(() => fetchAdminData(true), [fetchAdminData]);

    const value = useMemo(() => ({
        orders,
        users,
        loading,
        refreshing,
        refreshData,
        
        // Helper methods for easy access across admin pages
        getRecentOrders: (limit = 10) => orders.slice(0, limit),
        getPendingOrdersCount: () => orders.filter(o => o.status === 'pending').length,
        getTotalRevenue: () => totalRevenue
    }), [orders, users, loading, refreshing, refreshData, totalRevenue]);

    return (
        <AdminContext.Provider value={value}>
            {children}
        </AdminContext.Provider>
    );
};
