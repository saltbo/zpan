import { useQueryClient } from '@tanstack/react-query'
import { useCallback } from 'react'
import { toast } from 'sonner'
import { setActive } from '@/lib/auth-client'

// Makes a workspace the active one and drops the file listings of the old one.
// Resolves false, after telling the user why, when the switch fails.
export function useSwitchWorkspace() {
  const queryClient = useQueryClient()
  return useCallback(
    async (organizationId: string) => {
      const { error } = await setActive({ organizationId })
      if (error) {
        toast.error(error.message)
        return false
      }
      await queryClient.invalidateQueries({ queryKey: ['objects'] })
      return true
    },
    [queryClient],
  )
}
