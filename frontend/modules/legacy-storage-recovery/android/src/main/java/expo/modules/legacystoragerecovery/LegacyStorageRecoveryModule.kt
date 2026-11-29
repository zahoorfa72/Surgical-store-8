package expo.modules.legacystoragerecovery

import android.database.sqlite.SQLiteDatabase
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.FileOutputStream

/**
 * Reads the legacy AsyncStorage value without materializing the entire SQLite
 * row in Android's limited CursorWindow. Each SQL substring is deliberately
 * small; the complete value is streamed to a private app file.
 */
class LegacyStorageRecoveryModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("LegacyStorageRecovery")

    AsyncFunction("copyValueToFile") { key: String, destinationPath: String ->
      val context = appContext.reactContext
        ?: throw IllegalStateException("Android application context is unavailable")
      val databaseFile = context.getDatabasePath("RKStorage")
      if (!databaseFile.exists()) {
        throw IllegalStateException("The existing AsyncStorage database was not found")
      }

      val destination = File(destinationPath)
      destination.parentFile?.mkdirs()
      val database = SQLiteDatabase.openDatabase(
        databaseFile.absolutePath,
        null,
        SQLiteDatabase.OPEN_READONLY
      )

      try {
        val lengthCursor = database.rawQuery(
          "SELECT length(value) FROM catalystLocalStorage WHERE key = ?",
          arrayOf(key)
        )
        val totalCharacters = try {
          if (!lengthCursor.moveToFirst()) {
            throw IllegalStateException("The legacy cache key was not found in SQLite")
          }
          lengthCursor.getLong(0)
        } finally {
          lengthCursor.close()
        }

        FileOutputStream(destination, false).use { output ->
          var offset = 1L
          val chunkCharacters = 64 * 1024L
          while (offset <= totalCharacters) {
            val cursor = database.rawQuery(
              "SELECT substr(value, ?, ?) FROM catalystLocalStorage WHERE key = ?",
              arrayOf(offset.toString(), chunkCharacters.toString(), key)
            )
            val chunk = try {
              if (!cursor.moveToFirst()) {
                throw IllegalStateException("The legacy cache changed during recovery")
              }
              cursor.getString(0) ?: ""
            } finally {
              cursor.close()
            }
            if (chunk.isEmpty()) {
              throw IllegalStateException("SQLite returned an incomplete cache chunk")
            }
            output.write(chunk.toByteArray(Charsets.UTF_8))
            offset += chunk.codePointCount(0, chunk.length)
          }
          output.flush()
          output.fd.sync()
        }
        destination.length()
      } finally {
        database.close()
      }
    }
  }
}
