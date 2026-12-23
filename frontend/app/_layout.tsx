import { QueryClientProvider, hydrate } from "@tanstack/react-query";
import { readPersistedQueryCache } from "@/src/cache-persistence";
import { Stack } from "expo-router";
import React from "react";
import { Alert, LogBox } from "react-native";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { SafeAreaProvider } from "react-native-safe-area-context";

import { ErrorBoundary } from "@/src/components/error-boundary";
import { queryClient } from "@/src/query-client";
import { AuthProvider } from "@/src/auth";
import { AppLockGate } from "@/src/components/app-lock-gate";
import { OfflineProvider } from "@/src/offline";
import { ToastProvider } from "@/src/ui";
import { startDailyAutoBackup } from "@/src/auto-backup";
import { registerDailyBackupTask } from "@/src/daily-backup-task";

LogBox.ignoreAllLogs(true);

export default function RootLayout() {
  const [cacheReady, setCacheReady] = React.useState(false);
  const [cacheRecoveryError, setCacheRecoveryError] = React.useState<string | null>(null);
  React.useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const raw = await readPersistedQueryCache();
        if (raw) hydrate(queryClient, JSON.parse(raw));
      } catch (error) {
        console.error("[startup] Local cache recovery needs attention", error);
        if (mounted) {
          setCacheRecoveryError(error instanceof Error ? error.message : "The previous local cache could not be read.");
        }
      }
      if (mounted) setCacheReady(true);
    })();
    return () => { mounted = false; };
  }, []);

  React.useEffect(() => {
    if (!cacheRecoveryError) return;
    Alert.alert(
      "Local data needs recovery",
      cacheRecoveryError + "\n\nKeep this app installed. Do not clear app storage or uninstall it. Connect to the internet and make a verified backup before updating or reinstalling.",
    );
  }, [cacheRecoveryError]);

  React.useEffect(() => {
    if (!cacheReady) return;
    void registerDailyBackupTask();
    // If Drive is already connected, refresh the single cloud backup on app start.
    // Do not force a Drive upload just because the app opened.
    // Real data edits are debounced by cache persistence; daily backup remains enabled.
    return startDailyAutoBackup();
  }, [cacheReady]);

  if (!cacheReady) return null;
  return (
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider>
          <KeyboardProvider>
            <AuthProvider>
              <ToastProvider>
                <OfflineProvider>
                <AppLockGate>
                <Stack screenOptions={{ headerShown: false }}>
                  <Stack.Screen name="index" />
                  <Stack.Screen name="login" />
                  <Stack.Screen name="signup" />
                  <Stack.Screen name="forgot-password" />
                  <Stack.Screen name="(tabs)" />
                  <Stack.Screen name="product-form" options={{ presentation: "modal" }} />
                  <Stack.Screen name="purchase" options={{ presentation: "modal" }} />
                  <Stack.Screen name="purchases-history" options={{ presentation: "modal" }} />
                  <Stack.Screen name="sale-edit" options={{ presentation: "modal" }} />
                  <Stack.Screen name="payments" options={{ presentation: "modal" }} />
                  <Stack.Screen name="partners" options={{ presentation: "modal" }} />
                  <Stack.Screen name="parties" options={{ presentation: "modal" }} />
                  <Stack.Screen name="party-form" options={{ presentation: "modal" }} />
                  <Stack.Screen name="expenses" options={{ presentation: "modal" }} />
                  <Stack.Screen name="expense-form" options={{ presentation: "modal" }} />
                  <Stack.Screen name="users" options={{ presentation: "modal" }} />
                  <Stack.Screen name="user-form" options={{ presentation: "modal" }} />
                  <Stack.Screen name="sales-history" options={{ presentation: "modal" }} />
                  <Stack.Screen name="wholesale" options={{ presentation: "modal" }} />
                  <Stack.Screen name="receipt" options={{ presentation: "modal" }} />
                  <Stack.Screen name="return-form" options={{ presentation: "modal" }} />
                  <Stack.Screen name="purchase-return-form" options={{ presentation: "modal" }} />
                  <Stack.Screen name="returns" options={{ presentation: "modal" }} />
                  <Stack.Screen name="day-close" options={{ presentation: "modal" }} />
                  <Stack.Screen name="reports" options={{ presentation: "modal" }} />
                  <Stack.Screen name="customers-report" options={{ presentation: "modal" }} />
                  <Stack.Screen name="settings" options={{ presentation: "modal" }} />
                  <Stack.Screen name="security" options={{ presentation: "modal" }} />
                  <Stack.Screen name="notifications" options={{ presentation: "modal" }} />
                  <Stack.Screen name="backup-restore" options={{ presentation: "modal" }} />
                  <Stack.Screen name="trash" options={{ presentation: "modal" }} />
                </Stack>
                </AppLockGate>
                </OfflineProvider>
              </ToastProvider>
            </AuthProvider>
          </KeyboardProvider>
        </SafeAreaProvider>
      </QueryClientProvider>
    </ErrorBoundary>
  );
}
