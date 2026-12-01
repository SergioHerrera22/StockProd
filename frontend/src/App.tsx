import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { useEffect, type ReactNode } from 'react';
import { ToastProvider } from './components/Toast';
import { ConfirmProvider } from './components/ui';
import { Layout } from './components/Layout';
import { useAuth } from './store/auth';
import { hasPermissionWithFallback, type Permission } from './lib/permissions';
import Login from './pages/Login';
import Dashboard from './pages/Dashboard';
import Products from './pages/Products';
import LoadCenter from './pages/LoadCenter';
import Suppliers from './pages/Suppliers';
import StockPage from './pages/Stock';
import Deliveries from './pages/Deliveries';
import DeliveryNew from './pages/DeliveryNew';
import DeliveryDetail from './pages/DeliveryDetail';
import Entries from './pages/Entries';
import Transfers from './pages/Transfers';
import Counts from './pages/Counts';
import Movements from './pages/Movements';
import Users from './pages/Users';
import Locations from './pages/Locations';
import Reports from './pages/Reports';
import Reservations from './pages/Reservations';
import Alerts from './pages/Alerts';
import Repartos from './pages/Repartos';
import RepartoNew from './pages/RepartoNew';
import RepartoDetail from './pages/RepartoDetail';
import Approvals from './pages/Approvals';
import Reconciliation from './pages/Reconciliation';
import SettingsConfirmations from './pages/SettingsConfirmations';
import MiReparto from './pages/MiReparto';
import DeliveryDelays from './pages/DeliveryDelays';
import MerchandiseRequests from './pages/MerchandiseRequests';

function AuthBootstrap({ children }: { children: ReactNode }) {
  const refreshUser = useAuth((s) => s.refreshUser);
  useEffect(() => { void refreshUser(); }, [refreshUser]);
  return <>{children}</>;
}

function Protected({ children }: { children: ReactNode }) {
  const user = useAuth((s) => s.user);
  const authReady = useAuth((s) => s.authReady);
  const authError = useAuth((s) => s.authError);
  const refreshUser = useAuth((s) => s.refreshUser);
  if (!authReady) return <div className="p-8 text-center text-sm text-slate-500">Verificando sesión y permisos…</div>;
  if (authError) return <div className="mx-auto max-w-lg rounded-xl bg-white p-8 text-center shadow-sm"><h2 className="font-semibold text-slate-700">No se pudieron verificar tus permisos</h2><p className="mt-2 text-sm text-slate-500">{authError}</p><button className="mt-4 rounded-lg bg-brand-700 px-4 py-2 text-sm font-semibold text-white" onClick={() => void refreshUser()}>Reintentar</button></div>;
  if (!user) return <Navigate to="/login" replace />;
  return <>{children}</>;
}

function RequireAnyPerm({ perms, children }: { perms: Permission[]; children: ReactNode }) {
  const user = useAuth((s) => s.user);
  if (!user) return <Navigate to="/login" replace />;
  if (!perms.some((perm) => hasPermissionWithFallback(user.role, perm, user.permissions))) {
    return (
      <div className="rounded-xl bg-white p-8 text-center shadow-sm">
        <div className="text-4xl">🔒</div>
        <h2 className="mt-2 font-semibold text-slate-700">Sin permisos</h2>
        <p className="text-sm text-slate-400">Tu rol no tiene acceso a esta sección.</p>
      </div>
    );
  }
  return <>{children}</>;
}

function RequirePerm({ perm, children }: { perm: Permission; children: ReactNode }) {
  const user = useAuth((s) => s.user);
  if (!user) return <Navigate to="/login" replace />;
  if (!hasPermissionWithFallback(user.role, perm, user.permissions)) {
    return (
      <div className="rounded-xl bg-white p-8 text-center shadow-sm">
        <div className="text-4xl">🔒</div>
        <h2 className="mt-2 font-semibold text-slate-700">Sin permisos</h2>
        <p className="text-sm text-slate-400">Tu rol no tiene acceso a esta sección.</p>
      </div>
    );
  }
  return <>{children}</>;
}

export default function App() {
  return (
    <ToastProvider>
      <ConfirmProvider>
        <BrowserRouter>
          <AuthBootstrap>
          <Routes>
            <Route path="/login" element={<Login />} />
            <Route
              path="/"
              element={
                <Protected>
                  <Layout />
                </Protected>
              }
            >
              <Route index element={<RequirePerm perm="dashboard.read"><Dashboard /></RequirePerm>} />
              <Route path="entregas" element={<RequirePerm perm="deliveries.read"><Deliveries /></RequirePerm>} />
              <Route path="entregas/nueva" element={<RequirePerm perm="deliveries.write"><DeliveryNew /></RequirePerm>} />
              <Route path="entregas/:id/editar" element={<RequirePerm perm="deliveries.write"><DeliveryNew /></RequirePerm>} />
              <Route path="entregas/:id" element={<RequirePerm perm="deliveries.read"><DeliveryDetail /></RequirePerm>} />
              <Route path="stock" element={<RequirePerm perm="stock.read"><StockPage /></RequirePerm>} />
              <Route path="productos" element={<RequirePerm perm="products.read"><Products /></RequirePerm>} />
              <Route path="centro-carga" element={<RequirePerm perm="products.read"><LoadCenter /></RequirePerm>} />
              <Route path="proveedores" element={<RequirePerm perm="suppliers.manage"><Suppliers /></RequirePerm>} />
              <Route path="entradas" element={<RequirePerm perm="entries.read"><Entries /></RequirePerm>} />
              <Route path="transferencias" element={<RequirePerm perm="transfers.read"><Transfers /></RequirePerm>} />
              <Route path="pedir-mercaderia" element={<RequireAnyPerm perms={["merchandise_requests.use", "merchandise_requests.manage"]}><MerchandiseRequests /></RequireAnyPerm>} />
              <Route path="inventarios" element={<RequirePerm perm="counts.read"><Counts /></RequirePerm>} />
              <Route path="movimientos" element={<RequirePerm perm="movements.read"><Movements /></RequirePerm>} />
              <Route path="reportes" element={<RequirePerm perm="reports.read"><Reports /></RequirePerm>} />
              <Route path="alertas" element={<RequirePerm perm="alerts.read"><Alerts /></RequirePerm>} />
              <Route path="repartos" element={<RequirePerm perm="tracking.read"><Repartos /></RequirePerm>} />
              <Route path="repartos/nuevo" element={<RequirePerm perm="tracking.write"><RepartoNew /></RequirePerm>} />
              <Route path="repartos/:id" element={<RequirePerm perm="tracking.read"><RepartoDetail /></RequirePerm>} />
              <Route path="mi-reparto" element={<RequirePerm perm="tracking.gps"><MiReparto /></RequirePerm>} />
              <Route path="entregas-atrasos" element={<RequirePerm perm="tracking.read"><DeliveryDelays /></RequirePerm>} />
              <Route path="aprobaciones" element={<RequirePerm perm="approvals.read"><Approvals /></RequirePerm>} />
              <Route path="reconciliacion" element={<RequirePerm perm="audit.read"><Reconciliation /></RequirePerm>} />
              <Route path="config/confirmaciones" element={<RequirePerm perm="settings.write"><SettingsConfirmations /></RequirePerm>} />
              <Route path="usuarios" element={<RequirePerm perm="users.manage"><Users /></RequirePerm>} />
              <Route path="ubicaciones" element={<RequirePerm perm="locations.manage"><Locations /></RequirePerm>} />
              <Route path="reservas" element={<RequirePerm perm="deliveries.read"><Reservations /></RequirePerm>} />
            </Route>
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
          </AuthBootstrap>
        </BrowserRouter>
      </ConfirmProvider>
    </ToastProvider>
  );
}
