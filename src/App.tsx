import { Routes, Route, Navigate } from 'react-router-dom';
import Layout from './components/Layout';
import RequireRole from './components/RequireRole';
import { useDocumentTitle } from './hooks/useDocumentTitle';
import Home from './pages/Home';
import Login from './pages/Login';
import Submit from './pages/Submit';
import SubmitForm from './pages/SubmitForm';
import Requests from './pages/Requests';
import RequestDetail from './pages/RequestDetail';
import EditRequest from './pages/EditRequest';
import VerifyData from './pages/VerifyData';
import RequestReview from './pages/RequestReview';
import Engagement from './pages/Engagement';
import HocAcceptance from './pages/HocAcceptance';
import AckLetterPage from './pages/AckLetterPage';
import EndorsementLetterPage from './pages/EndorsementLetterPage';
import Admin from './pages/Admin';
import UserRoleManagement from './pages/UserRoleManagement';
import SlotManagement from './pages/SlotManagement';
import EngagementManagement from './pages/EngagementManagement';
import SignatoryManagement from './pages/SignatoryManagement';
import EmailTemplateManagement from './pages/EmailTemplateManagement';
import SlaManagement from './pages/SlaManagement';
import Profile from './pages/Profile';
import Dashboard from './pages/Dashboard';
import { ENDORSEMENT_ROUTE_ROLES } from './shared/endorsementSubmission';

export default function App() {
  useDocumentTitle();

  return (
    <Layout>
      <Routes>
        <Route path="/" element={<Home />} />
        <Route path="/login" element={<Login />} />
        {/* Only the Requestor role may create requests (mirrors the
            Request - Owner Access table permission, which is Requestor-only
            create). Other roles are redirected to the requests list. */}
        <Route
          path="/submit"
          element={
            <RequireRole roles={['Requestor']} fallback={<Navigate to="/requests" replace />}>
              <Submit />
            </RequireRole>
          }
        />
        <Route
          path="/submit/:channel/:formCode"
          element={
            <RequireRole roles={['Requestor']} fallback={<Navigate to="/requests" replace />}>
              <SubmitForm />
            </RequireRole>
          }
        />
        <Route path="/requests" element={<Requests />} />
        <Route path="/requests/:id" element={<RequestDetail />} />
        <Route path="/requests/:id/edit" element={<EditRequest />} />
        {/* Verify Data — Verifier (or admin) only, even via direct URL. */}
        <Route
          path="/requests/:id/verify-data"
          element={
            <RequireRole roles={['Administrators', 'Verifier']} fallback={<Navigate to="/requests" replace />}>
              <VerifyData />
            </RequireRole>
          }
        />
        {/* Review Request — Reviewer (or admin) only, even via direct URL. */}
        <Route
          path="/requests/:id/review"
          element={
            <RequireRole roles={['Administrators', 'Reviewer']} fallback={<Navigate to="/requests" replace />}>
              <RequestReview />
            </RequireRole>
          }
        />
        <Route path="/requests/:id/engagement" element={<Engagement />} />
        <Route
          path="/requests/:id/hoc-acceptance"
          element={
            <RequireRole roles={['Administrators', 'HOC']} fallback={<Navigate to="/requests" replace />}>
              <HocAcceptance />
            </RequireRole>
          }
        />
        <Route path="/requests/:id/ack-letter" element={<AckLetterPage />} />
        <Route
          path="/requests/:id/endorsement-letter"
          element={
            <RequireRole
              roles={ENDORSEMENT_ROUTE_ROLES}
              fallback={<Navigate to="/requests" replace />}
            >
              <EndorsementLetterPage />
            </RequireRole>
          }
        />
        {/* Admin section — Administrators only. Reviewer/Verifier/Working GCPC
            and every other role are redirected to the requests list, even when
            navigating directly by URL (the nav links are hidden separately). */}
        <Route
          path="/admin"
          element={
            <RequireRole roles={['Administrators']} fallback={<Navigate to="/requests" replace />}>
              <Admin />
            </RequireRole>
          }
        />
        <Route
          path="/admin/user-roles"
          element={
            <RequireRole roles={['Administrators']} fallback={<Navigate to="/requests" replace />}>
              <UserRoleManagement />
            </RequireRole>
          }
        />
        <Route
          path="/admin/slots"
          element={
            <RequireRole roles={['Administrators']} fallback={<Navigate to="/requests" replace />}>
              <SlotManagement />
            </RequireRole>
          }
        />
        <Route
          path="/admin/engagements"
          element={
            <RequireRole roles={['Administrators']} fallback={<Navigate to="/requests" replace />}>
              <EngagementManagement />
            </RequireRole>
          }
        />
        <Route
          path="/admin/signatories"
          element={
            <RequireRole roles={['Administrators']} fallback={<Navigate to="/requests" replace />}>
              <SignatoryManagement />
            </RequireRole>
          }
        />
        <Route
          path="/admin/email-templates"
          element={
            <RequireRole roles={['Administrators']} fallback={<Navigate to="/requests" replace />}>
              <EmailTemplateManagement />
            </RequireRole>
          }
        />
        <Route
          path="/admin/sla-management"
          element={
            <RequireRole roles={['Administrators']} fallback={<Navigate to="/requests" replace />}>
              <SlaManagement />
            </RequireRole>
          }
        />
        <Route path="/profile" element={<Profile />} />
        <Route
          path="/dashboard"
          element={
            <RequireRole roles={['Administrators']} fallback={<Navigate to="/requests" replace />}>
              <Dashboard />
            </RequireRole>
          }
        />
      </Routes>
    </Layout>
  );
}
