package app.wecommander.mobile

import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** WECOMMANDER's own dark look, the same on every phone (no wallpaper colours). */
object Brand {
    val Background = Color(0xFF0B0D11)
    val Surface = Color(0xFF13161C)
    val SurfaceHigh = Color(0xFF1A1E26)
    val SurfaceHighest = Color(0xFF222733)
    val Stroke = Color(0xFF2A303C)
    val Accent = Color(0xFF60CDFF)
    val AccentInk = Color(0xFF00283B)
    val Success = Color(0xFF4ADE80)
    val Warning = Color(0xFFFBBF24)
    val Danger = Color(0xFFFF6B7A)
    val Text = Color(0xFFF2F4F8)
    val Muted = Color(0xFF9AA3B2)
}

private val colors = darkColorScheme(
    primary = Brand.Accent,
    onPrimary = Brand.AccentInk,
    primaryContainer = Color(0xFF0E3A52),
    onPrimaryContainer = Color(0xFFCDEEFF),
    secondary = Color(0xFFA5B4CF),
    onSecondary = Color(0xFF111827),
    secondaryContainer = Color(0xFF242B38),
    onSecondaryContainer = Color(0xFFDCE3F0),
    tertiary = Color(0xFFB79CFF),
    onTertiary = Color(0xFF1E0F4D),
    tertiaryContainer = Color(0xFF231B3D),
    onTertiaryContainer = Color(0xFFE5DBFF),
    error = Brand.Danger,
    onError = Color(0xFF3B0009),
    errorContainer = Color(0xFF3A1419),
    onErrorContainer = Color(0xFFFFD9DD),
    background = Brand.Background,
    onBackground = Brand.Text,
    surface = Brand.Background,
    onSurface = Brand.Text,
    surfaceVariant = Brand.SurfaceHigh,
    onSurfaceVariant = Brand.Muted,
    surfaceTint = Color.Transparent,
    surfaceContainerLowest = Brand.Background,
    surfaceContainerLow = Brand.Surface,
    surfaceContainer = Brand.Surface,
    surfaceContainerHigh = Brand.SurfaceHigh,
    surfaceContainerHighest = Brand.SurfaceHighest,
    inverseSurface = Brand.Text,
    inverseOnSurface = Brand.Background,
    inversePrimary = Color(0xFF00658E),
    outline = Color(0xFF3A4252),
    outlineVariant = Brand.Stroke,
    scrim = Color.Black,
)

private val shapes = Shapes(
    extraSmall = RoundedCornerShape(8.dp),
    small = RoundedCornerShape(12.dp),
    medium = RoundedCornerShape(16.dp),
    large = RoundedCornerShape(22.dp),
    extraLarge = RoundedCornerShape(28.dp),
)

private val typography = Typography().let { base ->
    base.copy(
        headlineSmall = base.headlineSmall.copy(fontWeight = FontWeight.SemiBold, letterSpacing = (-0.2).sp),
        titleLarge = base.titleLarge.copy(fontWeight = FontWeight.SemiBold, letterSpacing = (-0.2).sp),
        titleMedium = base.titleMedium.copy(fontWeight = FontWeight.SemiBold),
        titleSmall = base.titleSmall.copy(fontWeight = FontWeight.SemiBold),
        labelLarge = base.labelLarge.copy(fontWeight = FontWeight.SemiBold, letterSpacing = 0.2.sp),
    )
}

@Composable
fun WecommanderTheme(content: @Composable () -> Unit) {
    MaterialTheme(colorScheme = colors, shapes = shapes, typography = typography, content = content)
}
