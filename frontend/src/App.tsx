import { Navigate, Routes, Route, useLocation } from 'react-router-dom';
import { useEffect, lazy, Suspense } from 'react';
import { track } from '@vercel/analytics';
import Layout from "./components/Layout";
import Landing from "./pages/Landing";
import ErrorBoundary from "./components/ui/ErrorBoundary";

const AIChatPage = lazy(() => import("./components/AIChat/AIChatPage"));
const LMRPage = lazy(() => import("./components/LMR/LMRPage"));
const PostersPage = lazy(() => import("./components/Posters/PostersPage"));
const BoardPage = lazy(() => import("./components/Board/BoardPage"));
const StitchPage = lazy(() => import("./components/Stitch/StitchPage"));
const PlaygroundPage = lazy(() => import("./pages/PlaygroundPage"));
const BenchmarksPage = lazy(() => import("./pages/BenchmarksPage"));
const PitchPage = lazy(() => import("./pages/PitchPage"));

const RouteChangeTracker = () => {
  const location = useLocation();

  useEffect(() => {
    track('pageview', { url: location.pathname + location.search });
  }, [location]);

  return null;
};

const RouteFallback = () => (
  <div className="flex items-center justify-center min-h-screen">
    <div className="h-10 w-10 border-4 border-orange-300 border-t-orange-500 rounded-full animate-spin" />
  </div>
);

// Keyed by path so one route's error screen doesn't carry over to the next on client-side navigation.
const wrap = (path: string, children: React.ReactNode) => (
  <ErrorBoundary key={path}>{children}</ErrorBoundary>
);

const App = () => {
  return (
    <>
      <RouteChangeTracker />
      <Suspense fallback={<RouteFallback />}>
        <Routes>
          <Route path="/" element={wrap("/", <Layout><Landing /></Layout>)} />
          <Route path="/chat" element={wrap("/chat", <Layout><AIChatPage /></Layout>)} />
          <Route path="/lmr" element={wrap("/lmr", <Layout><LMRPage /></Layout>)} />
          <Route path="/posters" element={wrap("/posters", <Layout><PostersPage /></Layout>)} />
          <Route path="/board" element={wrap("/board", <Layout><BoardPage /></Layout>)} />
          <Route path="/stitch" element={wrap("/stitch", <Layout><StitchPage /></Layout>)} />
          <Route path="/playground" element={wrap("/playground", <Layout><PlaygroundPage /></Layout>)} />
          <Route path="/benchmarks" element={wrap("/benchmarks", <Layout><BenchmarksPage /></Layout>)} />
          <Route path="/pitch" element={wrap("/pitch", <PitchPage />)} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Suspense>
    </>
  );
};

export default App;
