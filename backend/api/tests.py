import re
from django.conf import settings
from django.core.cache import cache
from django.test import TestCase
from django.contrib.auth.models import User
from rest_framework.test import APIClient
from rest_framework import status
import base64
from .models import Profile, About, Skill, Message, SiteSettings, Project, SocialLink


class PortfolioAPITests(TestCase):
    def setUp(self):
        self.client = APIClient()
        self.admin_user = User.objects.create_superuser(
            username='testadmin',
            email='admin@example.com',
            password='Password123!'
        )
        self.sample_pdf_b64 = base64.b64encode(b'%PDF-1.4\n%test\n').decode('utf-8')
        Profile.objects.create(
            full_name='MUTHU SELVAM.M',
            resume_data=self.sample_pdf_b64,
            resume_url='/api/resume/',
            resume_filename='Custom_Resume.pdf'
        )
        About.objects.create(heading='Test Heading')
        SiteSettings.objects.create(theme_mode='dark')
        Skill.objects.create(name='Python', category='Programming', display_order=1)

    def test_public_portfolio_endpoint(self):
        """GET /api/portfolio/ should return 200 and structured portfolio data without authentication."""
        res = self.client.get('/api/portfolio/')
        self.assertEqual(res.status_code, status.HTTP_200_OK)
        self.assertIn('profile', res.data)
        self.assertIn('skills', res.data)
        self.assertIn('settings', res.data)
        self.assertEqual(res.data['profile']['full_name'], 'MUTHU SELVAM.M')

    def test_contact_form_submission_with_sanitization(self):
        """POST /api/contact/ should strip XSS tags and save message."""
        payload = {
            'name': 'Visitor <script>alert("xss")</script>',
            'email': 'visitor@example.com',
            'subject': 'Inquiry',
            'message': 'Hello <b>Muthu</b>!'
        }
        res = self.client.post('/api/contact/', payload, format='json')
        self.assertEqual(res.status_code, status.HTTP_201_CREATED)
        msg = Message.objects.first()
        self.assertIsNotNone(msg)
        self.assertEqual(msg.name, 'Visitor')
        self.assertEqual(msg.message, 'Hello Muthu!')

    def test_auth_login_success(self):
        """POST /api/auth/login/ returns JWT tokens for superuser."""
        res = self.client.post('/api/auth/login/', {
            'username': 'testadmin',
            'password': 'Password123!'
        }, format='json')
        self.assertEqual(res.status_code, status.HTTP_200_OK)
        self.assertIn('access', res.data)
        self.assertIn('refresh', res.data)

    def test_auth_login_invalid_password(self):
        """POST /api/auth/login/ fails for wrong password."""
        res = self.client.post('/api/auth/login/', {
            'username': 'testadmin',
            'password': 'WrongPassword'
        }, format='json')
        self.assertEqual(res.status_code, status.HTTP_401_UNAUTHORIZED)

    def test_admin_protected_routes_require_jwt(self):
        """Admin endpoints should reject unauthenticated requests."""
        res = self.client.get('/api/admin/profile/')
        self.assertEqual(res.status_code, status.HTTP_401_UNAUTHORIZED)

    def test_partial_hero_update_preserves_uploaded_resume(self):
        """Partial PUT on /api/admin/profile/ (e.g. from HeroTab) must NOT clear resume_data."""
        self.client.force_authenticate(user=self.admin_user)
        res = self.client.put('/api/admin/profile/', {
            'hero_line3': 'DEVELOPER',
            'tagline': 'Updated tagline'
        }, format='json')
        self.assertEqual(res.status_code, status.HTTP_200_OK)
        profile = Profile.objects.first()
        self.assertEqual(profile.hero_line3, 'DEVELOPER')
        self.assertEqual(profile.resume_url, '/api/resume/')
        self.assertEqual(profile.resume_data, self.sample_pdf_b64)

    def test_project_and_social_link_crud_with_placeholder_url(self):
        """Creating a project with '#' or scheme-less URL and adding Instagram social link should both succeed."""
        self.client.force_authenticate(user=self.admin_user)
        proj_res = self.client.post('/api/admin/projects/', {
            'title': 'New Portfolio App',
            'short_description': 'Built with React & Django',
            'github_url': 'github.com/muthuselvamm472-pythonstack/demo',
            'live_demo_url': '#',
            'technologies': ['React', 'Django'],
            'is_featured': True,
            'display_order': 1
        }, format='json')
        self.assertEqual(proj_res.status_code, status.HTTP_201_CREATED)
        self.assertEqual(Project.objects.count(), 1)
        self.assertEqual(Project.objects.first().github_url, 'https://github.com/muthuselvamm472-pythonstack/demo')
        self.assertEqual(Project.objects.first().live_demo_url, '')

        soc_res = self.client.post('/api/admin/social/', {
            'platform': 'Instagram',
            'url': 'https://www.instagram.com/_.selva_edr._/',
            'icon': 'Instagram',
            'display_order': 4
        }, format='json')
        self.assertEqual(soc_res.status_code, status.HTTP_201_CREATED)
        self.assertEqual(SocialLink.objects.filter(platform='Instagram').count(), 1)

    def test_refresh_token_rotation_and_blacklist(self):
        """POST /api/auth/token/refresh/ rotates refresh tokens and blacklists the spent token."""
        login_res = self.client.post('/api/auth/login/', {
            'username': 'testadmin',
            'password': 'Password123!'
        }, format='json')
        self.assertEqual(login_res.status_code, status.HTTP_200_OK)
        first_refresh = login_res.data['refresh']

        # First rotation should return a new access and rotated refresh token
        rot1 = self.client.post('/api/auth/token/refresh/', {'refresh': first_refresh}, format='json')
        self.assertEqual(rot1.status_code, status.HTTP_200_OK)
        self.assertIn('access', rot1.data)
        self.assertIn('refresh', rot1.data)
        second_refresh = rot1.data['refresh']
        self.assertNotEqual(second_refresh, first_refresh)

        # Replaying the spent first refresh token must be rejected
        replay = self.client.post('/api/auth/token/refresh/', {'refresh': first_refresh}, format='json')
        self.assertEqual(replay.status_code, status.HTTP_401_UNAUTHORIZED)

        # Using the rotated refresh token for a second cycle succeeds
        rot2 = self.client.post('/api/auth/token/refresh/', {'refresh': second_refresh}, format='json')
        self.assertEqual(rot2.status_code, status.HTTP_200_OK)
        self.assertIn('access', rot2.data)
        self.assertIn('refresh', rot2.data)

    def test_portfolio_version_changes_on_update_and_disables_cache(self):
        """GET /api/portfolio/version/ updates immediately after any mutation and disables caching."""
        v1_res = self.client.get('/api/portfolio/version/')
        self.assertEqual(v1_res.status_code, status.HTTP_200_OK)
        self.assertIn('no-store', v1_res['Cache-Control'])
        v1 = v1_res.data['version']

        self.client.force_authenticate(user=self.admin_user)
        self.client.post('/api/admin/skills/', {
            'name': 'MySQL',
            'category': 'Database',
            'display_order': 2,
            'is_visible': True,
        }, format='json')

        v2_res = self.client.get('/api/portfolio/version/')
        self.assertEqual(v2_res.status_code, status.HTTP_200_OK)
        self.assertNotEqual(v1, v2_res.data['version'])

    def test_non_staff_user_forbidden_from_admin_endpoints(self):
        """Non-staff users must be rejected with 403 on admin endpoints."""
        regular_user = User.objects.create_user(
            username='viewer',
            email='viewer@example.com',
            password='StrongPassword99!'
        )
        self.client.force_authenticate(user=regular_user)
        for endpoint in ['/api/admin/profile/', '/api/admin/skills/', '/api/auth/me/']:
            res = self.client.get(endpoint)
            self.assertEqual(res.status_code, status.HTTP_403_FORBIDDEN)

    def test_change_credentials_rejects_weak_password(self):
        """POST /api/auth/change-credentials/ enforces Django password strength validation."""
        self.client.force_authenticate(user=self.admin_user)
        res = self.client.post('/api/auth/change-credentials/', {
            'current_password': 'Password123!',
            'new_username': 'testadmin',
            'new_password': '123',
        }, format='json')
        self.assertEqual(res.status_code, status.HTTP_400_BAD_REQUEST)

    def test_dangerous_javascript_urls_stripped_on_admin_save(self):
        """Admin endpoints must never persist javascript: URIs."""
        self.client.force_authenticate(user=self.admin_user)
        # Optional text URL field (blank=True) strips unsafe URI to ''
        prof_img_res = self.client.put('/api/admin/profile/', {
            'profile_image_url': 'javascript:alert(1)',
        }, format='json')
        self.assertEqual(prof_img_res.status_code, status.HTTP_200_OK)
        self.assertEqual(Profile.objects.first().profile_image_url, '')

        # Required button1_url (blank=False) strips unsafe URI and fails validation cleanly rather than saving it
        prof_btn_res = self.client.put('/api/admin/profile/', {
            'button1_url': 'javascript:alert(1)',
        }, format='json')
        self.assertEqual(prof_btn_res.status_code, status.HTTP_400_BAD_REQUEST)
        self.assertNotIn('javascript:', Profile.objects.first().button1_url.lower())

        # Optional URLField on Project strips unsafe URI cleanly
        proj_res = self.client.post('/api/admin/projects/', {
            'title': 'Safe Project',
            'github_url': 'javascript:alert(1)',
            'live_demo_url': 'https://example.com',
            'display_order': 1,
        }, format='json')
        self.assertEqual(proj_res.status_code, status.HTTP_201_CREATED)
        self.assertEqual(Project.objects.get(title='Safe Project').github_url, '')

    def test_contact_rate_limit_enforces_five_per_minute(self):
        """POST /api/contact/ enforces the 5/minute contact throttle scope."""
        cache.clear()
        try:
            payload = {
                'name': 'Visitor',
                'email': 'visitor@example.com',
                'subject': 'Hello',
                'message': 'Testing rate limit protection.',
            }
            for _ in range(5):
                res = self.client.post('/api/contact/', payload, format='json')
                self.assertEqual(res.status_code, status.HTTP_201_CREATED)
            blocked = self.client.post('/api/contact/', payload, format='json')
            self.assertEqual(blocked.status_code, status.HTTP_429_TOO_MANY_REQUESTS)
        finally:
            cache.clear()

    def test_cors_wildcard_vercel_blocked_and_own_project_allowed(self):
        """CORS regex must match only muthu-s-portfolio Vercel deployments, not arbitrary vercel.app subdomains."""
        patterns = [re.compile(p) for p in settings.CORS_ALLOWED_ORIGIN_REGEXES]
        self.assertTrue(any(p.match('https://muthu-s-portfolio.vercel.app') for p in patterns))
        self.assertTrue(any(p.match('https://muthu-s-portfolio-git-main-preview.vercel.app') for p in patterns))
        self.assertFalse(any(p.match('https://evil-attacker.vercel.app') for p in patterns))


