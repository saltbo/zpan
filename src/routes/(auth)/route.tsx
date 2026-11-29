import { createFileRoute, Outlet } from '@tanstack/react-router'
import { AuthLayout } from '@/components/auth/auth-layout'

export const Route = createFileRoute('/(auth)')({
  component: AuthRoute,
})

/** Sign-in, sign-up, and password pages share one layout, which carries language and theme because they need no session. */
function AuthRoute() {
  return (
    <AuthLayout>
      <Outlet />
    </AuthLayout>
  )
}
