import React, { lazy, Suspense, useEffect } from 'react';
import { Loader2 } from 'lucide-react';
import { Toaster } from 'sonner';
import { BrowserRouter as Router, Routes, Route, Navigate } from 'react-router-dom';
import './lib/heroSlidesCache';
import { AuthProvider, useAuth } from './context/AuthContext';
import { CartProvider } from './context/CartContext';
import { LanguageProvider, useLanguage } from './context/LanguageContext';
import Navbar from './components/Navbar';
import Home from './pages/Home';
import Catalog from './pages/Catalog';
import ProductDetail from './pages/ProductDetail';
import CoordinateDetail from './pages/CoordinateDetail';
import AdminLayout from './components/AdminLayout';
import RoleGate from './components/RoleGate';
import Login from './pages/Login';
import Cart from './pages/Cart';
import Orders from './pages/Orders';
import OrderDetail from './pages/OrderDetail';
import OrderConfirmation from './pages/OrderConfirmation';
import CartDrawer from './components/CartDrawer';
import Footer from './components/Footer';
import BottomNav from './components/BottomNav';
import WhatsAppButton from './components/WhatsAppButton';
import { prefetchCatalogIndex } from './lib/catalog/catalogService';
import AnalyticsTracker from './components/AnalyticsTracker';
import MetaPixelTracker from './components/MetaPixelTracker';

// Admin pages — lazy loaded so public users never download this code
const AdminDashboard    = lazy(() => import('./pages/AdminDashboard'));
const AdminProducts     = lazy(() => import('./pages/AdminProducts'));
const AdminDiscounts    = lazy(() => import('./pages/AdminDiscounts'));
const AdminCoordinates  = lazy(() => import('./pages/AdminCoordinates'));
const AdminStock        = lazy(() => import('./pages/AdminStock'));
const AdminHero         = lazy(() => import('./pages/AdminHero'));
const AdminHeroVideo    = lazy(() => import('./pages/AdminHeroVideo'));
const AdminCategoryTiles = lazy(() => import('./pages/AdminCategoryTiles'));
const AdminCustomers    = lazy(() => import('./pages/AdminCustomers'));
const AdminOrders       = lazy(() => import('./pages/AdminOrders'));
const AdminWhatsApp     = lazy(() => import('./pages/AdminWhatsApp'));
const AdminReports      = lazy(() => import('./pages/AdminReports'));
const AdminReturns      = lazy(() => import('./pages/AdminReturns'));
const AdminAnalytics    = lazy(() => import('./pages/AdminAnalytics'));
const AdminDeliveryPrices = lazy(() => import('./pages/AdminDeliveryPrices'));
const McpAuthorize      = lazy(() => import('./pages/McpAuthorize'));
// Owner-only floating counter — lazy so its code stays out of the visitor bundle.
const LiveVisitorsBadge = lazy(() => import('./components/admin/LiveVisitorsBadge'));
const PosTerminal       = lazy(() => import('./pages/PosTerminal'));
const PosRegisterClose  = lazy(() => import('./pages/PosRegisterClose'));

function CatalogWarmup() {
  useEffect(() => {
    prefetchCatalogIndex();
  }, []);
  return null;
}

/** Loads the live-visitor badge only for admin profiles (the server re-checks the owner). */
function AdminLiveVisitors() {
  const { user, role } = useAuth();
  if (!user || role !== 'admin') return null;
  return (
    <Suspense fallback={null}>
      <LiveVisitorsBadge />
    </Suspense>
  );
}

const AdminSpinner = () => (
  <div className="flex min-h-screen items-center justify-center bg-gray-50/50">
    <Loader2 className="h-7 w-7 animate-spin text-gray-400" aria-label="Loading" />
  </div>
);

const AdminRoute: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <RoleGate allow={['admin']} pending={<AdminSpinner />}>
    <AdminLayout>
      <Suspense fallback={<AdminSpinner />}>
        {children}
      </Suspense>
    </AdminLayout>
  </RoleGate>
);

/** POS is a dedicated full-screen, touch-first surface — deliberately not wrapped in AdminLayout. */
const PosRoute: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <RoleGate allow={['admin', 'cashier']} pending={<AdminSpinner />}>
    <Suspense fallback={<AdminSpinner />}>{children}</Suspense>
  </RoleGate>
);

const AppContent = () => {
  const { t } = useLanguage();
  return (
    <div className="min-h-screen flex flex-col">
      <Routes>
        {/* Admin Routes */}
        <Route path="/admin" element={<AdminRoute><AdminDashboard /></AdminRoute>} />
        <Route path="/admin/hero" element={<AdminRoute><AdminHero /></AdminRoute>} />
        <Route path="/admin/hero-video" element={<AdminRoute><AdminHeroVideo /></AdminRoute>} />
        <Route path="/admin/category-tiles" element={<AdminRoute><AdminCategoryTiles /></AdminRoute>} />
        <Route path="/admin/products" element={<AdminRoute><AdminProducts /></AdminRoute>} />
        <Route path="/admin/discounts" element={<AdminRoute><AdminDiscounts /></AdminRoute>} />
        <Route path="/admin/coordinates" element={<AdminRoute><AdminCoordinates /></AdminRoute>} />
        <Route path="/admin/stock" element={<AdminRoute><AdminStock /></AdminRoute>} />
        <Route path="/admin/orders" element={<AdminRoute><AdminOrders /></AdminRoute>} />
        <Route path="/admin/customers" element={<AdminRoute><AdminCustomers /></AdminRoute>} />
        <Route path="/admin/delivery-prices" element={<AdminRoute><AdminDeliveryPrices /></AdminRoute>} />
        <Route path="/admin/whatsapp" element={<AdminRoute><AdminWhatsApp /></AdminRoute>} />
        <Route path="/admin/reports" element={<AdminRoute><AdminReports /></AdminRoute>} />
        <Route path="/admin/returns" element={<AdminRoute><AdminReturns /></AdminRoute>} />
        <Route path="/admin/analytics" element={<AdminRoute><AdminAnalytics /></AdminRoute>} />
        <Route path="/admin/settings" element={<AdminRoute><div className="p-10 text-center">{t('admin.settings.comingSoon')}</div></AdminRoute>} />

        {/* Point of Sale — admin or cashier, own full-screen layout */}
        <Route path="/pos" element={<PosRoute><PosTerminal /></PosRoute>} />
        <Route path="/pos/close" element={<PosRoute><PosRegisterClose /></PosRoute>} />

        {/* Public Routes */}
        <Route path="*" element={
          <>
            <Navbar />
            <main className="flex min-h-0 flex-1 flex-col">
              <Routes>
                <Route path="/" element={<Home />} />
                <Route path="/catalog" element={<Catalog />} />
                <Route path="/coordinate/:id" element={<CoordinateDetail />} />
                <Route path="/product/:id" element={<ProductDetail />} />
                <Route path="/login" element={<Login />} />
                <Route path="/mcp-authorize" element={<Suspense fallback={null}><McpAuthorize /></Suspense>} />
                <Route path="/cart" element={<Cart />} />
                <Route path="/orders" element={<Orders />} />
                <Route path="/orders/confirmation/:orderId" element={<OrderConfirmation />} />
                <Route path="/orders/:orderId" element={<OrderDetail />} />
                <Route path="*" element={<Navigate to="/" />} />
              </Routes>
            </main>
            <Footer />
            <CartDrawer />
            <BottomNav />
            <WhatsAppButton />
          </>
        } />
      </Routes>
    </div>
  );
};

export default function App() {
  return (
    <AuthProvider>
      <LanguageProvider>
        <CartProvider>
          <Router>
            <Toaster
              position="top-center"
              richColors
              closeButton
              offset="5rem"
              visibleToasts={4}
              expand
              toastOptions={{
                classNames: {
                  toast: 'w-[min(100vw-2rem,26rem)] max-w-[min(100vw-2rem,26rem)]',
                  description: 'whitespace-pre-wrap break-words text-left leading-snug',
                },
              }}
            />
            <AppContent />
            <CatalogWarmup />
            <AnalyticsTracker />
            <MetaPixelTracker />
            <AdminLiveVisitors />
          </Router>
        </CartProvider>
      </LanguageProvider>
    </AuthProvider>
  );
}
